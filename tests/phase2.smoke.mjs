/**
 * tests/phase2.smoke.mjs
 * Dependency-free regression checks for P2.1 (MatScope) and P2.2 (sizing).
 * Run with: node tests/phase2.smoke.mjs
 */
import assert from 'node:assert/strict';

const { MatScope } = await import('../src/utils/matScope.js');
const { ImageUtils } = await import('../src/utils/image.js');
const { CONFIG_DEFAULTS } = await import('../src/defaults/config.js');

let passed = 0;
let failed = 0;

async function check(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`PASS  ${name}`);
    } catch (err) {
        failed++;
        process.exitCode = 1;
        console.log(`FAIL  ${name}: ${err.message}`);
    }
}

/** Fake Emscripten handle: deleting twice throws, so guards are really tested. */
function fakeHandle(label) {
    return {
        label,
        deleted: false,
        isDeleted() { return this.deleted; },
        delete() {
            if (this.deleted) throw new Error(`double free of ${label}`);
            this.deleted = true;
        }
    };
}

// ---------------------------------------------------------------------------
// P2.1 - MatScope
// ---------------------------------------------------------------------------
await check('P2.1 track() disposes every registered object', () => {
    const a = fakeHandle('a');
    const b = fakeHandle('b');
    MatScope.run((scope) => {
        scope.track(a);
        scope.track(b);
        assert.equal(a.deleted, false);
    });
    assert.equal(a.deleted, true);
    assert.equal(b.deleted, true);
});

await check('P2.1 keep() transfers ownership out of the scope', () => {
    const kept = fakeHandle('kept');
    const dropped = fakeHandle('dropped');
    const out = MatScope.run((scope) => {
        scope.track(kept);
        scope.track(dropped);
        return scope.keep(kept);
    });
    assert.equal(out, kept);
    assert.equal(kept.deleted, false, 'kept object must survive');
    assert.equal(dropped.deleted, true, 'other objects must be released');
    kept.delete();
});

await check('P2.1 release() disposes immediately and is not double-freed later', () => {
    const early = fakeHandle('early');
    MatScope.run((scope) => {
        scope.track(early);
        scope.release(early);
        assert.equal(early.deleted, true);
    });
    assert.equal(early.deleted, true);
});

await check('P2.1 already-deleted objects are skipped (no double free)', () => {
    const manual = fakeHandle('manual');
    MatScope.run((scope) => {
        scope.track(manual);
        manual.delete(); // someone else freed it first
    });
    assert.equal(manual.deleted, true);
});

await check('P2.1 untracked objects with only delete() are released too', () => {
    const plain = { deleted: false, delete() { this.deleted = true; } };
    MatScope.run((scope) => {
        scope.track(plain);
    });
    assert.equal(plain.deleted, true);
});

await check('P2.1 run() disposes when the callback throws', () => {
    const leaked = fakeHandle('leaked');
    assert.throws(() => {
        MatScope.run((scope) => {
            scope.track(leaked);
            throw new Error('boom');
        });
    }, /boom/);
    assert.equal(leaked.deleted, true);
});

await check('P2.1 runAsync() disposes when the callback rejects', async () => {
    const leaked = fakeHandle('leaked-async');
    await assert.rejects(
        MatScope.runAsync(async (scope) => {
            scope.track(leaked);
            await Promise.resolve();
            throw new Error('boom-async');
        }),
        /boom-async/
    );
    assert.equal(leaked.deleted, true);
});

await check('P2.1 runAsync() keeps the resolved value', async () => {
    const kept = fakeHandle('kept-async');
    const value = await MatScope.runAsync(async (scope) => {
        scope.track(kept);
        return scope.keep(kept);
    });
    assert.equal(value, kept);
    assert.equal(kept.deleted, false);
    kept.delete();
});

await check('P2.1 nested scopes dispose independently', () => {
    const outer = fakeHandle('outer');
    const inner = fakeHandle('inner');
    MatScope.run((s1) => {
        s1.track(outer);
        MatScope.run((s2) => {
            s2.track(inner);
        });
        assert.equal(inner.deleted, true);
        assert.equal(outer.deleted, false);
    });
    assert.equal(outer.deleted, true);
});

await check('P2.1 track(null) and release(null) are no-ops', () => {
    MatScope.run((scope) => {
        scope.track(null);
        scope.track(undefined);
        scope.release(null);
    });
});

// ---------------------------------------------------------------------------
// P2.2 - decode cap + aspect-preserving processing size
// ---------------------------------------------------------------------------
await check('P2.2 DEFAULT_MAX_DECODE_DIMENSION is 2400', () => {
    assert.equal(ImageUtils.DEFAULT_MAX_DECODE_DIMENSION, 2400);
    assert.equal(CONFIG_DEFAULTS.dimensions.max_decode_dimension, 2400);
});

await check('P2.2 fit_dimensions downscales a 4:3 photo into the page box', () => {
    const fit = ImageUtils.fit_dimensions(4000, 3000, 1640, 2332);
    assert.equal(fit.width, 1640);
    assert.equal(fit.height, 1230);
    assert.ok(Math.abs(fit.scale - 0.41) < 1e-9);
});

await check('P2.2 fit_dimensions never upscales a small sheet', () => {
    const fit = ImageUtils.fit_dimensions(666, 820, 1640, 2332);
    assert.equal(fit.width, 666);
    assert.equal(fit.height, 820);
    assert.equal(fit.scale, 1);
});

await check('P2.2 fit_dimensions fits portrait photos by height', () => {
    const fit = ImageUtils.fit_dimensions(3000, 4000, 1640, 2332);
    assert.equal(fit.width, 1640);
    assert.equal(fit.height, 2187);
});

await check('P2.2 compute_processing_box never goes below the page size', () => {
    const fromPage = ImageUtils.compute_processing_box(CONFIG_DEFAULTS, {
        page_dimensions: [1640, 2332]
    });
    assert.deepEqual(fromPage, { boxW: 1640, boxH: 2332 });

    const noTemplate = ImageUtils.compute_processing_box(CONFIG_DEFAULTS, null);
    assert.deepEqual(noTemplate, { boxW: 666, boxH: 820 });
});

console.log(`\n${passed}/${passed + failed} checks passed`);
// Nothing keeps the loop alive, but exit explicitly for a stable code.
process.exit(process.exitCode || 0);
