/**
 * src/logger.js
 */
export const LOG_LEVELS = {
    DEBUG: 10,
    INFO: 20,
    WARNING: 30,
    ERROR: 40,
    SILENT: 99
};

class OMRLogger {
    constructor() {
        this.callback = null;
        this.level = LOG_LEVELS.INFO;
    }

    setCallback(cb) {
        this.callback = cb;
    }

    /** Accepts 'debug' | 'info' | ... or a numeric level. */
    setLevel(level) {
        if (typeof level === 'number') {
            this.level = level;
            return;
        }
        const key = String(level ?? 'INFO').toUpperCase();
        this.level = LOG_LEVELS[key] ?? LOG_LEVELS.INFO;
    }

    getLevel() {
        return this.level;
    }

    isLevelEnabled(level) {
        const value = typeof level === 'number'
            ? level
            : (LOG_LEVELS[String(level).toUpperCase()] ?? LOG_LEVELS.SILENT);
        return value >= this.level;
    }

    info(msg) { this.logToMain('INFO', msg); }
    warning(msg) { this.logToMain('WARNING', msg); }
    error(msg) { this.logToMain('ERROR', msg); }
    debug(msg) { this.logToMain('DEBUG', msg); }
    critical(msg) { this.logToMain('ERROR', `CRITICAL: ${msg}`); }

    logToMain(level, message) {
        // P4.6: a muted level must never reach postMessage (10k IPC messages
        // from should_explain_scoring used to saturate the main thread).
        if (!this.isLevelEnabled(level)) return;

        if (this.callback) {
            this.callback(level, message);
            return;
        }
        if (typeof self !== 'undefined' && self.postMessage) {
            self.postMessage({
                type: 'LOG',
                payload: { level, message: String(message) }
            });
        } else {
            console.log(`[${level}] ${message}`);
        }
    }
}

const omrLogger = new OMRLogger();
export default omrLogger;
