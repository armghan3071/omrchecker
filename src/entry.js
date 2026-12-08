/**
 * src/entry.js
 * Complete Port: Exclusion, Multi-Marked, Errors, and Stats
 */
import logger from './logger.js';
import { CONFIG_DEFAULTS } from './defaults/config.js';
import { Template } from './template.js';
import { EvaluationConfig, evaluate_concatenated_response } from './evaluation.js';
import { open_config_with_defaults, open_template_with_defaults, get_concatenated_response } from './utils/parsing.js';
import { VFS, Paths, setup_dirs_for_paths, setup_outputs_for_template, appendToCsv, flushAllCsvs } from './utils/file.js';
import { InteractionUtils, Stats } from './utils/interaction.js';
import { ImageUtils } from './utils/image.js';
import { MatScope } from './utils/matScope.js';
import { ERROR_CODES } from './constants.js';

export const STATS = new Stats();

export async function process_dir(rootDir, currDir, args = {}) {
    // P4.5: orchestration knobs shared by the layout and grading paths.
    const runOptions = {
        onProgress: typeof args.onProgress === 'function' ? args.onProgress : null,
        isAborted: typeof args.isAborted === 'function' ? args.isAborted : null,
        streamOnly: Boolean(args.streamOnly),
        enableShowImage: args.enableShowImage ?? true,
        // P4.4: 'blob' avoids Base64 inflation for preview/result images.
        outputImageFormat: args.outputImageFormat === 'blob' ? 'blob' : 'base64',
        // P5.4: legacy workers ask the main thread to decode one sheet at a time.
        beforeFile: typeof args.beforeFile === 'function' ? args.beforeFile : null,
        // P5.3: capture-time quality metadata, keyed by file name.
        qualityMap: args.quality && typeof args.quality === 'object' ? args.quality : null
    };

    // 1. Config
    // P6.1: never hand CONFIG_DEFAULTS itself to a run (processors could
    // mutate it); open_config_with_defaults returns a fresh merged object.
    const localConfigPath = `${currDir}/config.json`;
    const tuningConfig = VFS.files.has(localConfigPath)
        ? open_config_with_defaults(localConfigPath)
        : structuredClone(CONFIG_DEFAULTS);

    // 2. Template
    let template = null;
    const localTemplatePath = `${currDir}/template.json`;
    if (VFS.files.has(localTemplatePath)) {
        // P6.1: route through the same defaults + validation path as every
        // other template consumer (customLabels/outputColumns arrays too).
        const templateJson = open_template_with_defaults(localTemplatePath);
        templateJson._path = localTemplatePath;
        template = new Template(templateJson, tuningConfig);
    }

    // 3. Evaluation
    let evaluationConfig = null;
    const localEvalPath = `${currDir}/evaluation.json`;
    if (!args.setLayout && VFS.files.has(localEvalPath) && template) {
        try {
            evaluationConfig = await EvaluationConfig.create(currDir, localEvalPath, template, tuningConfig);
        } catch (err) {
            // P6.5: an invalid evaluation must not leave the template's Mats
            // (marker/reference/LUT) alive for the worker's lifetime.
            template.dispose();
            throw err;
        }
    }

    // 4. Find Images
    let imageFiles = [];
    for (const [path, _] of VFS.files.entries()) {
        if (path.startsWith(currDir) && /\.(png|jpe?g|webp|bmp)$/i.test(path)) {
            imageFiles.push(path);
        }
    }

    // --- MISSING LOGIC: File Exclusion ---
    const excludedFiles = new Set();
    if (template) {
        // Exclude pre-processor files (e.g., omr_marker.jpg / alignment reference)
        template.pre_processors.forEach(pp => {
            // pp.exclude_files() returns array of relative paths or filenames
            if (typeof pp.exclude_files === 'function') {
                pp.exclude_files().forEach(f => {
                    // Handle both absolute VFS paths and simple filenames
                    if (f.startsWith('/')) excludedFiles.add(`inputs${f}`);
                    else excludedFiles.add(`${currDir}/${f}`);
                    excludedFiles.add(f); // Add raw filename just in case
                });
            }
        });
    }
    if (evaluationConfig) {
        // Exclude answer key images
        evaluationConfig.excludeFiles.forEach(f => {
             excludedFiles.add(f);
             excludedFiles.add(`${currDir}/${f}`);
        });
    }

    // Filter images
    imageFiles = imageFiles.filter(f => {
        const fname = f.split('/').pop();
        // Check full path or filename match
        return !excludedFiles.has(f) && !excludedFiles.has(fname);
    });
    // -------------------------------------

    if (imageFiles.length === 0) {
        logger.info(`No valid images found in ${currDir} (Checked ${excludedFiles.size} exclusions).`);
        template?.dispose();
        return;
    }

    if (!template) {
        throw new Error(`Images found but no template.json in ${currDir}`);
    }

    // 5. Setup Outputs & Run
    try {
    if (args.setLayout) {
        logger.info("--- Running in SET LAYOUT Mode ---");
        const results = await show_template_layouts(imageFiles, template, tuningConfig, runOptions);
        flushAllCsvs();
        return results;
    } else {
        const relativeDir = currDir.replace(rootDir, '').replace(/^\//, '');
        const outputDir = `${args.output_dir}/${relativeDir}`;
        const paths = new Paths(outputDir);

        setup_dirs_for_paths(paths);
        const outputsNs = setup_outputs_for_template(paths, template);

        const results = await process_files(
            imageFiles, template, tuningConfig, evaluationConfig, outputsNs,
            args.includeOutputImages, runOptions
        );

        print_stats(imageFiles.length, tuningConfig);
        // P4.6: materialize the buffered CSVs before the caller reads VFS.
        flushAllCsvs();
        return results;
    }
    } finally {
        // P6.5: release the LUTs, marker and reference Mats held by this run.
        template.dispose();
    }
}

async function show_template_layouts(files, template, config, options = {}) {
    const results = [];
    for (let i = 0; i < files.length; i++) {
        // P4.5: let a pending ABORT message run between sheets.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (options.isAborted && options.isAborted()) {
            logger.info(`Layout generation aborted after ${i} of ${files.length} sheets.`);
            break;
        }

        const filePath = files[i];
        const fileName = filePath.split('/').pop();

        // P5.4: the worker may need the main thread to supply the pixels.
        if (options.beforeFile) await options.beforeFile(filePath, i);

        logger.info(`Generating Layout: ${fileName}`);

        try {
            const item = await MatScope.runAsync(async (scope) => {
                const inOmr = await ImageUtils.get_image_by_name(filePath, {
                    maxDim: config.dimensions?.max_decode_dimension ?? ImageUtils.DEFAULT_MAX_DECODE_DIMENSION
                });
                if (!inOmr || inOmr.isDeleted()) return null;

                // Ownership of inOmr transfers to apply_preprocessors (it deletes it).
                const processed = scope.track(await template.image_instance_ops.apply_preprocessors(
                    filePath,
                    inOmr,
                    template
                ));

                if (!processed) {
                    logger.error(`Could not preprocess ${fileName} for layout check.`);
                    return null;
                }

                const layoutImg = scope.track(template.image_instance_ops.draw_template_layout(
                    processed,
                    template,
                    false,
                    false,
                    2
                ));

                const layoutImage = options.outputImageFormat === 'blob'
                    ? await ImageUtils.matToBlob(layoutImg, { maxWidth: 1280 })
                    : await ImageUtils.matToBase64(layoutImg);
                InteractionUtils.show(`Layout: ${fileName}`, layoutImg, {
                    config,
                    enableShowImage: options.enableShowImage
                });

                return { fileName, layoutImage };
            });

            if (item) {
                results.push(item);
                if (options.onProgress) {
                    options.onProgress({ completed: i + 1, total: files.length, result: item });
                }
            }
        } catch (err) {
            logger.error(`Layout generation failed for ${fileName}: ${err.message}`);
        }
    }
    return results;
}

async function process_files(files, template, config, evalConfig, outputsNs, includeImages = false, options = {}) {
    STATS.startTime = Date.now();
    const results = [];

    // Reset global stats
    STATS.files_moved = 0;
    STATS.files_not_moved = 0;

    for (let i = 0; i < files.length; i++) {
        const filePath = files[i];
        const fileName = filePath.split('/').pop();

        // P4.5: yield the macrotask queue between sheets so ABORT messages are
        // delivered and mobile OS watchdogs never see one long synchronous block.
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (options.isAborted && options.isAborted()) {
            logger.info(`Batch aborted after ${i} of ${files.length} sheets.`);
            break;
        }

        logger.info(`Processing (${i + 1}/${files.length}): ${fileName}`);

        // P5.4: legacy iOS - fetch this sheet's luma from the main thread now,
        // so only one ~4 MB buffer exists in flight.
        if (options.beforeFile) await options.beforeFile(filePath, i);

        // Release debug Mats saved by the previous sheet (if any)
        template.image_instance_ops.reset_all_save_img();

        try {
            const resultItem = await process_single_file(
                filePath, fileName, template, config, evalConfig, outputsNs, includeImages, options
            );
            if (resultItem) results.push(resultItem);
        } catch (err) {
            // P2.1: isolate the failure to this file; keep grading the batch.
            logger.error(`Failed to process ${fileName}: ${err.message}`);
            try {
                const newFilePath = `${outputsNs.paths.errors_dir}/${fileName}`;
                const errRow = [fileName, filePath, newFilePath, "NA", ...outputsNs.empty_resp];
                appendToCsv(outputsNs.files_obj["Errors"], errRow);
            } catch (csvErr) {
                logger.error(`Could not append to Errors CSV: ${csvErr.message}`);
            }

            STATS.files_moved++;
            results.push({
                fileName,
                error: err.message,
                path: filePath
            });
        }

        // P4.5: stream per-sheet progress; drop heavy payloads when asked.
        if (options.onProgress) {
            const latest = results[results.length - 1];
            if (latest) {
                options.onProgress({ completed: i + 1, total: files.length, result: latest });
                if (options.streamOnly && latest.markedImage) delete latest.markedImage;
            }
        }
    }
    return results;
}

async function process_single_file(filePath, fileName, template, config, evalConfig, outputsNs, includeImages, options = {}) {
    const enableShowImage = options.enableShowImage ?? true;
    const outputImageFormat = options.outputImageFormat === 'blob' ? 'blob' : 'base64';
    return MatScope.runAsync(async (scope) => {
        const inOmr = await ImageUtils.get_image_by_name(filePath, {
            maxDim: config.dimensions?.max_decode_dimension ?? ImageUtils.DEFAULT_MAX_DECODE_DIMENSION
        });
        if (!inOmr || inOmr.isDeleted()) {
            throw new Error(`Could not decode image '${fileName}'`);
        }

        // P4.5: the decoded pixels are all we need - release the raw blob now
        // instead of holding every photo until the next batch.
        VFS.files.delete(filePath);

        // Ownership of inOmr transfers to apply_preprocessors (it deletes it).
        const processed = scope.track(await template.image_instance_ops.apply_preprocessors(
            filePath,
            inOmr,
            template
        ));

        // --- Error Handling (No Marker/Page) ---
        if (!processed) {
            const newFilePath = `${outputsNs.paths.errors_dir}/${fileName}`;
            logger.error(`Failed to process ${fileName}. Moving to ErrorFiles.`);

            const errRow = [fileName, filePath, newFilePath, "NA", ...outputsNs.empty_resp];
            appendToCsv(outputsNs.files_obj["Errors"], errRow);

            STATS.files_moved++;
            return {
                fileName,
                error: "Processing Failed",
                path: filePath
            };
        }
        // ------------------------------------------------------

        const saveDir = outputsNs.paths.save_marked_dir;

        // P2.7: skip the 3-channel overlay + 600 draw calls unless it is used.
        const needMarkedImage = Boolean(includeImages || config.outputs.show_image_level >= 2);
        const result = template.image_instance_ops.read_omr_response(
            template,
            processed,
            fileName,
            saveDir,
            needMarkedImage
        );

        const { response_dict, final_marked, multi_marked, confidence } = result;
        scope.track(final_marked);

        const omrResponse = get_concatenated_response(response_dict, template);

        let score = "NA";
        if (evalConfig) {
            score = evaluate_concatenated_response(omrResponse, evalConfig);
            logger.info(`Score: ${score}`);
        } else {
            // P4.6: avoid stringifying a large response when DEBUG is muted.
            if (logger.isLevelEnabled('DEBUG')) {
                logger.debug(`Response: ${JSON.stringify(omrResponse)}`);
            }
        }

        if (config.outputs.show_image_level >= 2) {
            InteractionUtils.show(`Marked: ${fileName}`, final_marked, { config, enableShowImage });
        }

        const respArray = template.outputColumns.map(col => omrResponse[col]);

        const resultItem = {
            fileName,
            score,
            response: omrResponse,
            confidence,
            imagePath: filePath,
            markedImagePath: `${saveDir}/${fileName}`,
            multiMarked: false
        };
        if (options.qualityMap && options.qualityMap[fileName]) {
            resultItem.quality = options.qualityMap[fileName];
        }
        if (includeImages && final_marked) {
            resultItem.markedImage = outputImageFormat === 'blob'
                ? await ImageUtils.matToBlob(final_marked, { maxWidth: 1280 })
                : await ImageUtils.matToBase64(final_marked);
        }

        // --- Multi-Marked Handling ---
        if (multi_marked && config.outputs.filter_out_multimarked_files) {
            logger.warning(`Found multi-marked file: '${fileName}'`);
            const newFilePath = `${outputsNs.paths.multi_marked_dir}/${fileName}`;

            const mmRow = [fileName, filePath, newFilePath, "NA", ...respArray];
            appendToCsv(outputsNs.files_obj["MultiMarked"], mmRow);

            STATS.files_moved++;
            resultItem.multiMarked = true;
        } else {
            STATS.files_not_moved++;
            const row = [fileName, filePath, `${saveDir}/${fileName}`, score, ...respArray];
            appendToCsv(outputsNs.files_obj["Results"], row);
        }
        // ---------------------------------------------

        return resultItem;
    });
}

// --- Print Stats ---
function print_stats(totalFiles, config) {
    const timeChecking = (Date.now() - (STATS.startTime || Date.now())) / 1000;
    // In browser, tracking start time is tricky due to async gaps,
    // so we just log the totals.

    logger.info("");
    logger.info(`Total file(s) moved (Errors/Multi): ${STATS.files_moved}`);
    logger.info(`Total file(s) processed (Results):  ${STATS.files_not_moved}`);
    logger.info(`Total time: ${timeChecking.toFixed(2)}s`);
    logger.info("--------------------------------");

    // Sanity check
    const totalProcessed = STATS.files_moved + STATS.files_not_moved;
    const tallyMsg = (totalFiles === totalProcessed) ? "Sum Tallied!" : "Not Tallying!";
    logger.info(`Total input file(s): ${totalFiles} (${tallyMsg})`);
}
