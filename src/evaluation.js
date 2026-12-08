/**
 * src/evaluation.js
 * Replaces evaluation.py
 */
import logger from './logger.js';
import {
    BONUS_SECTION_PREFIX,
    DEFAULT_SECTION_KEY,
    MARKING_VERDICT_TYPES
} from './schemas/constants.js';
import {
    open_evaluation_with_validation,
    parse_fields,
    parse_float_or_fraction
} from './utils/parsing.js';
import { VFS } from './utils/file.js';
import { ImageUtils } from './utils/image.js';
import { ImageInstanceOps } from './core.js';

// Helper to parse Python-style lists from CSV strings: "['A', 'B']" -> Array
function parsePythonList(str) {
    try {
        // Replace single quotes with double quotes for JSON compatibility
        const jsonStr = String(str).replace(/'/g, '"');
        return JSON.parse(jsonStr);
    } catch (e) {
        return str; // Fallback to raw string
    }
}

// Minimal RFC-4180 CSV row tokenizer (handles quoted cells, escaped quotes
// and embedded commas without pulling in a dependency).
function parseCsvRow(line) {
    const cells = [];
    let cur = "";
    let inQuotes = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQuotes) {
            if (ch === '"' && line[i + 1] === '"') {
                cur += '"';
                i++;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                cur += ch;
            }
        } else if (ch === '"') {
            inQuotes = true;
        } else if (ch === ',') {
            cells.push(cur.trim());
            cur = "";
        } else {
            cur += ch;
        }
    }
    cells.push(cur.trim());
    return cells;
}

class AnswerMatcher {
    constructor(answerItem, sectionMarkingScheme, policy = "exact") {
        this.sectionMarkingScheme = sectionMarkingScheme;
        this.answerItem = answerItem;
        this.policy = policy;
        this.answerType = sectionMarkingScheme.isBonus
            ? "bonus"
            : this.validateAndGetAnswerType(answerItem);
        this.setDefaultsFromScheme(sectionMarkingScheme);
    }

    isStandardAnswer(element) {
        return typeof element === 'string' && element.length >= 1;
    }

    validateAndGetAnswerType(answerItem) {
        if (this.isStandardAnswer(answerItem)) return "standard";

        if (Array.isArray(answerItem)) {
            // Check for multiple-correct: ['A', 'B']
            if (answerItem.every(i => this.isStandardAnswer(i))) {
                return "multiple-correct";
            }
            // Check for weighted: [['A', 1], ['B', 0.5]]
            const isWeighted = answerItem.every(i => Array.isArray(i) && i.length === 2);
            if (isWeighted) return "multiple-correct-weighted";
        }

        throw new Error(`Unable to determine answer type: ${JSON.stringify(answerItem)}`);
    }

    setDefaultsFromScheme(scheme) {
        this.emptyVal = scheme.emptyVal;
        // P3.6: "standard" matchers only ever read their marking, so a clone per
        // question was pure waste; multi-correct variants still need their own.
        this.marking = (this.answerType === "standard")
            ? scheme.marking
            : structuredClone(scheme.marking);

        if (this.answerType === "multiple-correct") {
            for (const ans of this.answerItem) {
                this.marking[`correct-${ans}`] = this.marking["correct"];
            }
        } else if (this.answerType === "multiple-correct-weighted") {
            for (const [ans, score] of this.answerItem) {
                this.marking[`correct-${ans}`] = parse_float_or_fraction(score);
            }
        }
    }

    /** Option labels this question accepts. */
    allowedValues() {
        if (this.answerType === "multiple-correct") return this.answerItem;
        if (this.answerType === "multiple-correct-weighted") return this.answerItem.map(i => i[0]);
        if (this.answerType === "standard") return [this.answerItem];
        return [];
    }

    /**
     * Canonical, order-insensitive token list for a marked answer.
     * Single-character options ("AB" vs "BA") sort their characters; multi-char
     * labels ("10", "Yes") are matched greedily longest-first, never split.
     */
    tokenize(value) {
        if (typeof value !== "string" || value.length === 0) return [];

        const allowed = this.allowedValues();
        const singleChar = allowed.length > 0 && allowed.every(a => a.length === 1);
        if (singleChar) return value.split("").sort();

        const sorted = [...allowed].sort((a, b) => b.length - a.length);
        const tokens = [];
        let rest = value;
        while (rest.length > 0) {
            const hit = sorted.find(t => t.length > 0 && rest.startsWith(t));
            if (!hit) {
                tokens.push(rest[0]);
                rest = rest.slice(1);
                continue;
            }
            tokens.push(hit);
            rest = rest.slice(hit.length);
        }
        return tokens.sort();
    }

    /** Weight of one option (1 for plain multiple-correct, else its fraction). */
    optionWeight(token) {
        if (this.answerType !== "multiple-correct-weighted") return 1;
        const entry = this.answerItem.find(([ans]) => ans === token);
        return entry ? parse_float_or_fraction(entry[1]) : 0;
    }

    /** Credit for exactly the given marked option tokens. */
    creditFor(tokens) {
        const fullCredit = this.marking["correct"] ?? 0;
        if (this.answerType !== "multiple-correct-weighted") return fullCredit;

        const key = `correct-${tokens.join("")}`;
        if (Object.prototype.hasOwnProperty.call(this.marking, key)) return this.marking[key];

        const sum = tokens.reduce((s, t) => s + this.optionWeight(t), 0);
        return sum > 0 ? sum : fullCredit;
    }

    getVerdictMarking(markedAnswer) {
        let verdict = "incorrect";
        let scoreOverride = null;

        if (this.answerType === "bonus") {
            // P3.6: bonus sections award their `unmarked` / `correct` marking
            // without needing a matching answer-key entry.
            verdict = (markedAnswer === this.emptyVal) ? "unmarked" : "correct";
        } else if (this.answerType === "standard") {
            verdict = (markedAnswer === this.emptyVal) ? "unmarked" :
                      (markedAnswer === this.answerItem) ? "correct" : "incorrect";
        } else {
            const allowedAnswers = this.allowedValues();
            const allowedSets = allowedAnswers.map(a => new Set(this.tokenize(a)));

            // Every option the question accepts, combined
            const union = new Set();
            for (const s of allowedSets) for (const t of s) union.add(t);

            const markedTokens = this.tokenize(markedAnswer);
            const markedSet = new Set(markedTokens);
            const fullCredit = this.marking["correct"] ?? 0;
            const totalWeight = [...union].reduce((s, t) => s + this.optionWeight(t), 0);

            const hasAll = (target) => target.size > 0 &&
                target.size === markedSet.size &&
                [...target].every(t => markedSet.has(t));

            // Upstream membership: the marked set equals one accepted answer
            // ("['A','B','AB']" means A, B or both). Marking every accepted
            // option is obviously also correct.
            const isExact = allowedSets.some(hasAll) || (union.size > 1 && hasAll(union));

            if (markedAnswer === this.emptyVal) {
                verdict = "unmarked";
            } else if (isExact) {
                verdict = `correct-${markedAnswer}`;
                scoreOverride = this.creditFor(markedTokens);
            } else if (this.policy === "any_of") {
                // One accepted option among the marks is enough
                const hit = markedTokens.find(t => allowedSets.some(s => s.size === 1 && s.has(t)));
                if (hit) {
                    verdict = `correct-${hit}`;
                    scoreOverride = this.creditFor([hit]);
                }
            } else if (this.policy === "all_required") {
                // Same set semantics as exact; kept as an explicit policy name
                if (union.size > 0 && hasAll(union)) {
                    verdict = `correct-${markedAnswer}`;
                    scoreOverride = this.creditFor([...union]);
                }
            } else if (this.policy === "partial_weighted") {
                // No wrong marks and only part of the options -> proportional credit
                const noWrong = [...markedSet].every(t => union.has(t));
                if (noWrong && totalWeight > 0) {
                    const got = [...markedSet].reduce((s, t) => s + this.optionWeight(t), 0);
                    verdict = `correct-${markedAnswer}`;
                    scoreOverride = fullCredit * (got / totalWeight);
                }
            }
            // "exact": a partial marking of multiple options stays incorrect.
        }

        // NOTE: a legitimate 0 must not fall through to the `incorrect` penalty.
        const rawScore = Object.prototype.hasOwnProperty.call(this.marking, verdict)
            ? this.marking[verdict]
            : undefined;
        const score = scoreOverride !== null ? scoreOverride : (rawScore ?? this.marking["incorrect"]);
        return { verdict, score };
    }
}

class SectionMarkingScheme {
    constructor(key, scheme, emptyVal) {
        this.sectionKey = key;
        this.emptyVal = emptyVal;
        this.isBonus = key.startsWith(BONUS_SECTION_PREFIX);

        if (key === DEFAULT_SECTION_KEY) {
            this.questions = null;
            this.marking = this.parseMarking(scheme);
        } else {
            this.questions = parse_fields(key, scheme.questions);
            this.marking = this.parseMarking(scheme.marking);
        }
    }

    parseMarking(markingObj) {
        const res = {};
        for (const type of MARKING_VERDICT_TYPES) {
            res[type] = parse_float_or_fraction(markingObj[type]);
        }
        return res;
    }
}

export class EvaluationConfig {
    constructor(currDir, evalPath, template, tuningConfig) {
        this.currDir = currDir;
        this.template = template;
        this.tuningConfig = tuningConfig;

        const json = open_evaluation_with_validation(evalPath);
        this.options = json.options || {};
        this.markingSchemes = json.marking_schemes;
        this.sourceType = json.source_type;

        this.shouldExplainScoring = this.options.should_explain_scoring || false;
        this.multiMarkPolicy = this.options.multi_mark_policy || "exact";
        this.questionsInOrder = [];
        this.excludeFiles = [];
        this.questionToScheme = {};
        this.sectionMarkingSchemes = {};
        this.questionToMatcher = {};

        // 1. Load Answer Key
        let answersInOrder = [];

        if (this.sourceType === "csv") {
            const csvPath = `${currDir}/${this.options.answer_key_csv_path}`;
            if (VFS.files.has(csvPath)) {
                // Excel/Numbers exports carry a UTF-8 BOM and CRLF line endings.
                const content = String(VFS.files.get(csvPath)).replace(/^\uFEFF/, '');
                let isFirstDataRow = true;

                for (const rawLine of content.split(/\r?\n/)) {
                    if (!rawLine.trim()) continue;

                    const cells = parseCsvRow(rawLine);
                    const q = cells[0];
                    const a = cells.length > 1 ? cells.slice(1).join(',') : '';
                    if (!q) continue;

                    // Auto-skip an optional 'question,answer' header row
                    if (isFirstDataRow) {
                        isFirstDataRow = false;
                        const isKnownLabel = template?.all_parsed_labels?.has?.(q) ?? false;
                        if (/^question/i.test(q) && /^answer/i.test(a) && !isKnownLabel) continue;
                    }

                    this.questionsInOrder.push(q);
                    answersInOrder.push(parsePythonList(a));
                }
            } else if (this.options.answer_key_image_path) {
                // P3.6: the scanned key is extracted after construction.
                logger.info(`[Evaluation] Answer key CSV missing; will extract from '${this.options.answer_key_image_path}'.`);
            } else {
                throw new Error(`Answer key CSV not found: ${csvPath}`);
            }
        } else {
            this.questionsInOrder = parse_fields("questions_in_order", this.options.questions_in_order || []);
            answersInOrder = this.options.answers_in_order || [];
        }

        this._pendingAnswerKeyImage = this.questionsInOrder.length === 0 &&
            Boolean(this.options.answer_key_image_path);

        if (!this._pendingAnswerKeyImage && this.questionsInOrder.length !== answersInOrder.length) {
            throw new Error(
                `Answer key mismatch: found ${this.questionsInOrder.length} question(s) but ${answersInOrder.length} answer(s).`
            );
        }

        // The answer key scan itself must never be graded as a student sheet
        if (this.options.answer_key_image_path) {
            this.excludeFiles.push(this.options.answer_key_image_path);
        }

        // 2. Setup Schemes
        for (const [key, scheme] of Object.entries(this.markingSchemes)) {
            const instance = new SectionMarkingScheme(key, scheme, template.global_empty_val);
            if (key === DEFAULT_SECTION_KEY) {
                this.defaultScheme = instance;
            } else {
                this.sectionMarkingSchemes[key] = instance;
                instance.questions.forEach(q => this.questionToScheme[q] = instance);
            }
        }

        // 3. Map Questions to Matchers
        this._buildMatchers(answersInOrder);
    }

    /** Build matchers for keyed questions plus every BONUS-section question. */
    _buildMatchers(answersInOrder) {
        this.questionToMatcher = {};
        this.questionsInOrder.forEach((q, idx) => {
            const scheme = this.questionToScheme[q] || this.defaultScheme;
            this.questionToMatcher[q] = new AnswerMatcher(answersInOrder[idx], scheme, this.multiMarkPolicy);
        });

        for (const scheme of Object.values(this.sectionMarkingSchemes)) {
            if (!scheme.isBonus) continue;
            for (const q of scheme.questions || []) {
                if (this.questionToMatcher[q]) continue;
                if (!this.questionsInOrder.includes(q)) this.questionsInOrder.push(q);
                this.questionToMatcher[q] = new AnswerMatcher("", scheme, this.multiMarkPolicy);
            }
        }
    }

    /** Async factory: builds the config and, if needed, reads the scanned key. */
    static async create(currDir, evalPath, template, tuningConfig) {
        const config = new EvaluationConfig(currDir, evalPath, template, tuningConfig);
        if (config._pendingAnswerKeyImage) {
            await config.extractAnswerKeyFromImage();
        }
        return config;
    }

    /**
     * P3.6: grade a scan of the teacher's master sheet once and use it as the
     * answer key (upstream's `answer_key_image_path`).
     */
    async extractAnswerKeyFromImage() {
        const rawPath = this.options.answer_key_image_path;
        const candidates = [rawPath, `inputs/${rawPath}`, `${this.currDir}/${rawPath}`];
        const imagePath = candidates.find(
            (p) => VFS.files.has(p) && typeof VFS.files.get(p) !== 'string'
        );

        if (!imagePath) {
            logger.error(`[Evaluation] Answer key image not found: ${rawPath}`);
            return;
        }

        const ops = new ImageInstanceOps(this.tuningConfig);
        try {
            const inOmr = await ImageUtils.get_image_by_name(imagePath, {
                maxDim: this.tuningConfig.dimensions?.max_decode_dimension ?? ImageUtils.DEFAULT_MAX_DECODE_DIMENSION
            });
            if (!inOmr) return;

            const processed = await ops.apply_preprocessors(imagePath, inOmr, this.template);
            if (!processed) {
                logger.error('[Evaluation] Answer key image could not be preprocessed.');
                return;
            }

            let result;
            try {
                result = ops.read_omr_response(this.template, processed, imagePath, null, false);
            } finally {
                if (processed && !processed.isDeleted()) processed.delete();
            }

            // The teacher may pin the column order explicitly (required by the
            // schema whenever answer_key_image_path is used).
            const columns = Array.isArray(this.options.questions_in_order) && this.options.questions_in_order.length
                ? parse_fields("questions_in_order", this.options.questions_in_order)
                : this.template.outputColumns;

            const questions = [];
            const answers = [];
            for (const col of columns) {
                const val = result.response_dict[col] ?? this.template.global_empty_val ?? '';
                questions.push(col);
                answers.push(val === '' ? [] : [val]);
            }

            this.questionsInOrder = questions;
            this._buildMatchers(answers);
            this._pendingAnswerKeyImage = false;
            logger.info(`[Evaluation] Extracted ${answers.length} answers from '${imagePath}'.`);
        } catch (err) {
            logger.error(`[Evaluation] Answer key extraction failed: ${err.message}`);
        } finally {
            ops.reset_all_save_img();
        }
    }
}

export function evaluate_concatenated_response(response, config) {
    let score = 0.0;
    const explanations = config.shouldExplainScoring ? [] : null;

    for (const q of config.questionsInOrder) {
        const marked = response[q];
        if (marked !== undefined) {
            const matcher = config.questionToMatcher[q];
            const { verdict, score: delta } = matcher.getVerdictMarking(marked);
            score += delta;

            if (explanations) {
                explanations.push(`Q: ${q} | Marked: ${marked} | Verdict: ${verdict} | Delta: ${delta}`);
            }
        }
    }

    // P4.6: one DEBUG IPC message per sheet instead of one per question.
    if (explanations && explanations.length) {
        logger.debug(explanations.join('\n'));
    }

    return score;
}
