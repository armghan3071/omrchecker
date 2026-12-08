import logger from '../logger.js';
import { ImagePreprocessor } from './manager.js';
import { ImageUtils } from '../utils/image.js';
import { MatScope } from '../utils/matScope.js';

export class FeatureBasedAlignment extends ImagePreprocessor {
    static NAME = "FeatureBasedAlignment"
    constructor(...args) {
        super(...args);
        const options = this.options;

        this.refName = options.reference;
        this.maxFeatures = parseInt(options.maxFeatures ?? 500);
        this.goodMatchPercent = options.goodMatchPercent ?? 0.15;
        this.ratioThreshold = options.ratioThreshold ?? 0.78;
        this.transform2d = options["2d"] || false;

        this.orb = new cv.ORB(this.maxFeatures);

        this.refKeypoints = null;
        this.refDescriptors = null;
        this.refImg = null;
    }

    exclude_files() {
        return this.refName ? [this.refName] : [];
    }

    /** P6.5: ORB, its reference descriptors and the cached reference Mat. */
    dispose() {
        if (this.refKeypoints) { this.refKeypoints.delete(); this.refKeypoints = null; }
        if (this.refDescriptors) { this.refDescriptors.delete(); this.refDescriptors = null; }
        if (this.refImg) { this.refImg.delete(); this.refImg = null; }
        if (this.orb) { this.orb.delete(); this.orb = null; }
    }

    async ensureReferenceLoaded() {
        if (this.refImg) return;

        // Reference assets are small; keep them cached across sheets.
        const rawRef = await ImageUtils.get_image_by_name(this.refName, { cache: true });
        if (!rawRef) throw new Error(`Reference image ${this.refName} not found.`);

        this.refImg = ImageUtils.resize_util(
            rawRef,
            this.tuning_config.dimensions.processing_width,
            this.tuning_config.dimensions.processing_height
        );

        const grayRef = ImageUtils.to_gray(this.refImg);
        const emptyMask = new cv.Mat();
        const kps = new cv.KeyPointVector();
        const des = new cv.Mat();
        try {
            this.orb.detectAndCompute(grayRef, emptyMask, kps, des);
            this.refKeypoints = kps;
            this.refDescriptors = des;
        } catch (err) {
            kps.delete();
            des.delete();
            throw err;
        } finally {
            emptyMask.delete();
            grayRef.delete();
        }
    }

    async apply_filter(image, _filePath) {
        await this.ensureReferenceLoaded();

        return MatScope.run((scope) => {
            const gray = scope.track(ImageUtils.to_gray(image));
            const imgNorm = scope.track(ImageUtils.normalize_util(gray));

            const kps = scope.track(new cv.KeyPointVector());
            const des = scope.track(new cv.Mat());
            const emptyMask = scope.track(new cv.Mat());
            this.orb.detectAndCompute(imgNorm, emptyMask, kps, des);

            if (des.empty() || this.refDescriptors.empty() || des.rows < 8) {
                logger.error("[FeatureBasedAlignment] Insufficient ORB descriptors detected.");
                return null;
            }

            const matcher = scope.track(new cv.BFMatcher(cv.NORM_HAMMING, false));
            const goodMatches = [];

            if (typeof cv.DMatchVectorVector === 'function' && typeof matcher.knnMatch === 'function') {
                // Lowe's ratio test: a distinctive match beats its runner-up.
                const knn = scope.track(new cv.DMatchVectorVector());
                matcher.knnMatch(des, this.refDescriptors, knn, 2);

                for (let i = 0; i < knn.size(); i++) {
                    const pair = knn.get(i);
                    try {
                        if (pair.size() >= 2) {
                            const m = pair.get(0);
                            const n = pair.get(1);
                            if (m.distance < this.ratioThreshold * n.distance) goodMatches.push(m);
                        }
                    } finally {
                        pair.delete();
                    }
                }
            } else {
                // Older OpenCV.js builds: nearest neighbour + percentile cut
                const matches = scope.track(new cv.DMatchVector());
                matcher.match(des, this.refDescriptors, matches);
                for (let i = 0; i < matches.size(); i++) goodMatches.push(matches.get(i));
                goodMatches.sort((a, b) => a.distance - b.distance);
                goodMatches.length = Math.floor(goodMatches.length * this.goodMatchPercent);
            }

            goodMatches.sort((a, b) => a.distance - b.distance);
            if (goodMatches.length < 8) {
                logger.error(`[FeatureBasedAlignment] Too few distinctive matches (${goodMatches.length} < 8).`);
                return null;
            }

            const pts1 = [];
            const pts2 = [];
            for (const m of goodMatches) {
                const p1 = kps.get(m.queryIdx).pt;
                const p2 = this.refKeypoints.get(m.trainIdx).pt;
                pts1.push(p1.x, p1.y);
                pts2.push(p2.x, p2.y);
            }

            const nPts = goodMatches.length;
            const p1Mat = scope.track(cv.matFromArray(nPts, 1, cv.CV_32FC2, pts1));
            const p2Mat = scope.track(cv.matFromArray(nPts, 1, cv.CV_32FC2, pts2));
            const inliers = scope.track(new cv.Mat());
            const dsize = this.refImg.size();

            if (this.transform2d && typeof cv.estimateAffine2D === 'function') {
                const affineM = scope.track(cv.estimateAffine2D(p1Mat, p2Mat, inliers, cv.RANSAC, 4.0));
                if (!affineM || affineM.empty() || cv.countNonZero(inliers) < 6) {
                    logger.error("[FeatureBasedAlignment] RANSAC 2D affine estimation failed.");
                    return null;
                }
                const final = scope.track(new cv.Mat());
                cv.warpAffine(image, final, affineM, dsize, cv.INTER_LINEAR, cv.BORDER_REPLICATE);
                return scope.keep(final);
            }

            const h = scope.track(cv.findHomography(p1Mat, p2Mat, cv.RANSAC, 5.0, inliers));
            if (!h || h.empty() || cv.countNonZero(inliers) < 8 || Math.abs(cv.determinant(h)) < 1e-6) {
                logger.error("[FeatureBasedAlignment] Degenerate or low-inlier homography rejected.");
                return null;
            }

            const final = scope.track(new cv.Mat());
            cv.warpPerspective(image, final, h, dsize, cv.INTER_LINEAR, cv.BORDER_REPLICATE);
            return scope.keep(final);
        });
    }
}
