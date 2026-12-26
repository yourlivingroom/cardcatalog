import charwise from 'charwise';
import chokidar from 'chokidar';
import fs from 'fs';
import PQueue from 'p-queue';
import pathLib from 'path';

import { ClassicLevel } from 'classic-level';
import { EventEmitter } from 'events';

// npm release of charwise seems not to expose these
const KEY_BOTTOM = null;
const KEY_TOP = undefined;

// Per-document index bookkeeping is verbose; keep it off unless debugging.
const debug = process.env.CARDCATALOG_DEBUG
    ? console.log.bind(console)
    : () => {};

// The `catalogs` deprecation warning fires once per process, not per catalog.
let warnedCatalogs = false;

// Windows reports EPERM for files in a delete-pending state — the file is
// gone for practical purposes, but a handle (often the watcher's own) has
// yet to close. Retry with backoff: a pending delete becomes ENOENT, which
// callers already treat as removal, while a real permission problem stays
// EPERM and propagates.
async function retryingEperm(op) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await op();
        } catch (e) {
            if (e.code !== 'EPERM' || attempt >= 5) {
                throw e;
            }
            await new Promise((r) => setTimeout(r, 10 * 2 ** attempt));
        }
    }
}

function shallowMerge(o1, o2) {
    const result = {};

    for (const [k, v] of Object.entries(o1)) {
        if (v !== undefined) {
            result[k] = v;
        }
    }

    for (const [k, v] of Object.entries(o2)) {
        if (v !== undefined) {
            result[k] = v;
        }
    }

    return result;
}

// undefined is charwise's highest-sorting value, which is exactly why it's
// our KEY_TOP range sentinel — a key containing it would sort at the edge of
// every subtree range and silently escape prefix queries. Reject it anywhere
// in a key rather than let that happen.
function assertNoUndefined(key, what) {
    if (key === undefined) {
        throw new TypeError(
            what +
                ' must not contain undefined — it is reserved as the ' +
                'range-scan sentinel',
        );
    }

    if (Array.isArray(key)) {
        for (const element of key) {
            assertNoUndefined(element, what);
        }
    }
}

function validateIndexes(indexes) {
    if (typeof indexes !== 'object' || indexes === null) {
        throw new TypeError(
            'indexes must be an object mapping index names to configs',
        );
    }

    for (const [name, config] of Object.entries(indexes)) {
        if (
            name === '' ||
            name === '.' ||
            name === '..' ||
            /[/\\]/.test(name)
        ) {
            throw new TypeError(
                'invalid index name ' +
                    JSON.stringify(name) +
                    ': index names become directory names under indexPath',
            );
        }

        if (typeof config?.process !== 'function') {
            throw new TypeError(
                'index ' + JSON.stringify(name) + ' needs a process function',
            );
        }
    }
}

function validateOpts(opts) {
    if (typeof opts.dataPath !== 'string') {
        throw new TypeError('opts.dataPath must be a string');
    }
    if (typeof opts.indexPath !== 'string') {
        throw new TypeError('opts.indexPath must be a string');
    }
    if (typeof opts.shouldIndex !== 'function') {
        throw new TypeError('opts.shouldIndex must be a function');
    }
    if (typeof opts.chokidar !== 'object' || opts.chokidar === null) {
        throw new TypeError('opts.chokidar must be an object');
    }
    if (typeof opts.inline !== 'boolean') {
        throw new TypeError('opts.inline must be a boolean');
    }
    if (typeof opts.watch !== 'boolean') {
        throw new TypeError('opts.watch must be a boolean');
    }
}

export default function cardcatalog(indexes, opts = {}) {
    validateIndexes(indexes);

    opts = shallowMerge(
        {
            dataPath: './db',
            indexPath: './index',
            shouldIndex: () => true,
            chokidar: {},
            inline: false,
            watch: true,
        },
        opts,
    );
    validateOpts(opts);

    // Documents are identified everywhere — index keys, fileMeta, the public
    // API — by their dataPath-relative path, computed lexically. Physical
    // canonicalization (realpath) is deliberately avoided: it needs search
    // permission on every ancestor directory and fails outright on deleted
    // files, which is exactly the remove case.
    opts.dataPath = pathLib.resolve(opts.dataPath);

    // Relative inputs are taken as dataPath-relative already; absolute ones
    // are made relative. Both lexically. Separators are normalized to '/' on
    // every platform so index keys — and therefore whole index databases —
    // are portable between operating systems.
    function toRelPath(path) {
        return pathLib
            .relative(opts.dataPath, pathLib.resolve(opts.dataPath, path))
            .split(pathLib.sep)
            .join('/');
    }

    function toAbsPath(relPath) {
        return pathLib.join(opts.dataPath, relPath);
    }

    // Inline mode reads and never writes, so it creates neither dataPath nor
    // indexPath — a collection on read-only media stays queryable.
    if (opts.inline) {
        return inlineCatalog(indexes, opts, toRelPath, toAbsPath);
    }

    // Eagerly, before any database is constructed: classic-level would create
    // this lazily on first use, but then an unwritable location surfaces as
    // an opaque "Iterator is not open" on the first query instead of a
    // clearly attributable EACCES right here.
    fs.mkdirSync(opts.indexPath, { recursive: true });

    const indexDbs = Object.fromEntries(
        Object.entries(indexes).map(([k]) => [
            k,
            new ClassicLevel(pathLib.join(opts.indexPath, k)),
        ]),
    );

    // Each is opened once and shared. A database holds on to every sublevel ever
    // opened on it until it closes, so opening them as needed is a leak.
    const sublevels = Object.fromEntries(
        Object.entries(indexDbs).map(([k, db]) => [
            k,
            {
                index: db.sublevel('index', {
                    keyEncoding: charwise,
                    valueEncoding: indexes[k].valueEncoding ?? 'utf8',
                }),
                reverseIndex: db.sublevel('reverseIndex'),
                fileMeta: db.sublevel('fileMeta', { valueEncoding: 'json' }),
                problemDocuments: db.sublevel('problemDocuments', {
                    valueEncoding: 'json',
                }),
            },
        ]),
    );

    // `force` processes the document even if its mtime says it's unchanged. An
    // mtime can't be trusted for that when someone tells us of a change: rapid
    // writes can share a millisecond, and a restored file can be older than the
    // one it replaces.
    async function updatePath(relPath, remove, stats, force) {
        let fileContent;
        if (!remove) {
            try {
                fileContent = await retryingEperm(() =>
                    fs.promises.readFile(toAbsPath(relPath)),
                );
            } catch (e) {
                if (e.code === 'ENOENT') {
                    // The file vanished between the event and us reading it.
                    // Not an error: the watcher's unlink event will (or
                    // already did) clean up.
                    debug('Skipping vanished file', relPath);
                    return;
                }
                throw e;
            }
        }

        for (const k of Object.keys(indexes)) {
            const indexConfig = indexes[k];

            const fileMeta = (await sublevels[k].fileMeta.get(relPath)) ?? {};

            if (
                !force &&
                !remove &&
                !fileMeta.failed &&
                fileMeta.updatedAt &&
                fileMeta.updatedAt >= new Date(stats.mtimeMs).toISOString()
            ) {
                debug('For index ' + k + ' skipping ' + relPath + '.');
                continue;
            }

            const emitted = [];
            let failure = null;

            if (!remove) {
                try {
                    await indexes[k].process(
                        fileContent,
                        (k, v) => {
                            assertNoUndefined(k, 'emitted key');
                            emitted.push([buildKey(relPath, k), v]);
                        },
                        { path: relPath },
                    );
                } catch (e) {
                    // Quarantine is all-or-nothing: cards emitted before the
                    // throw are discarded, and the problem record is written
                    // as part of the same batch that clears the document's
                    // old cards.
                    failure = e;
                    emitted.length = 0;
                }
            }

            debug('\nFor index ' + k + ' updating ' + relPath + '.');
            debug('Deleting', fileMeta.indexKeys ?? []);
            debug('Emitting', emitted);

            const indexSublevel = sublevels[k].index;
            const reverseIndexSublevel = sublevels[k].reverseIndex;
            const fileMetaSublevel = sublevels[k].fileMeta;
            const problemDocumentsSublevel = sublevels[k].problemDocuments;

            const oldKeys = fileMeta.indexKeys ?? [];

            await indexDbs[k].batch([
                ...oldKeys.map((key) => ({
                    type: 'del',
                    sublevel: indexSublevel,
                    key,
                    keyEncoding: charwise,
                })),
                ...oldKeys.map((key) => ({
                    type: 'del',
                    sublevel: reverseIndexSublevel,
                    key,
                    keyEncoding: charwise,
                })),
                ...emitted.map(([key, value]) => ({
                    type: 'put',
                    sublevel: indexSublevel,
                    key,
                    value,
                    keyEncoding: charwise,
                    valueEncoding: indexConfig.valueEncoding ?? 'utf8',
                })),
                ...emitted.map(([key]) => ({
                    type: 'put',
                    sublevel: reverseIndexSublevel,
                    key,
                    value: relPath,
                    keyEncoding: charwise,
                    valueEncoding: 'utf8',
                })),
                failure
                    ? {
                          type: 'put',
                          sublevel: problemDocumentsSublevel,
                          key: relPath,
                          value: {
                              at: new Date().toISOString(),
                              message: failure.message,
                              stack: failure.stack,
                          },
                          valueEncoding: 'json',
                      }
                    : {
                          type: 'del',
                          sublevel: problemDocumentsSublevel,
                          key: relPath,
                      },
                remove
                    ? {
                          type: 'del',
                          sublevel: fileMetaSublevel,
                          key: relPath,
                      }
                    : {
                          type: 'put',
                          sublevel: fileMetaSublevel,
                          key: relPath,
                          value: {
                              indexKeys: emitted.map(([k]) => k),
                              updatedAt: new Date(stats.mtimeMs).toISOString(),
                              // `failed` defeats the mtime skip-guard above,
                              // so quarantined documents stay retryable even
                              // though their updatedAt is current.
                              ...(failure ? { failed: true } : {}),
                          },
                          valueEncoding: 'json',
                      },
            ]);

            if (failure) {
                catalog.emit('problem', {
                    index: k,
                    path: relPath,
                    error: failure,
                });
            } else if (fileMeta.failed) {
                // Previously quarantined, now successfully indexed or
                // removed — either way it's no longer a problem.
                catalog.emit('resolved', { index: k, path: relPath });
            }
        }
    }

    const queue = new PQueue({ concurrency: 5 });

    // Infrastructure failures — watcher errors, unreadable files, LevelDB
    // trouble — surface as an 'error' event with standard EventEmitter
    // semantics: unhandled means it throws, because a silently stale index
    // is worse than a crash. Document-level process() failures are NOT
    // errors; they're quarantined and emitted as 'problem'. Every failure
    // has exactly one owner: reindex() rejections belong to the caller and
    // are never also emitted here. (p-queue re-emits task rejections as its
    // own 'error' events, but it uses eventemitter3, which is inert with no
    // listener — so those are safely ignored.)
    function emitError(e) {
        catalog.emit('error', e);
    }

    // The queue lets updates to different files run in parallel, but two
    // updates to the same file must not interleave their read-fileMeta /
    // write-batch cycles — both would read the same starting fileMeta and the
    // loser's emitted keys would be orphaned. Each file's updates therefore
    // chain behind the previous one. The chain links up synchronously when
    // the queue starts the task (start order is insertion order, so per-file
    // FIFO holds), and the wait happens inside the task so the queue's
    // pending count — which 'idle' watches — covers it.
    const fileTails = new Map();

    function queueFileUpdate(relPath, remove, stats, force) {
        return queue.add(() => {
            const tail = fileTails.get(relPath) ?? Promise.resolve();
            const run = tail.then(() =>
                updatePath(relPath, remove, stats, force),
            );

            const tracked = run
                .catch(() => {})
                .finally(() => {
                    if (fileTails.get(relPath) === tracked) {
                        fileTails.delete(relPath);
                    }
                });
            fileTails.set(relPath, tracked);

            return run;
        });
    }

    function queueRemove(path) {
        const relPath = toRelPath(path);
        if (!opts.shouldIndex(relPath)) return;
        debug('watcher: unlink', relPath);
        queueFileUpdate(relPath, true).catch(emitError);
    }

    function queueUpdate(path, stats) {
        const relPath = toRelPath(path);
        if (!opts.shouldIndex(relPath, stats)) return;
        debug('watcher: add/change', relPath);
        queueFileUpdate(relPath, false, stats).catch(emitError);
    }

    // chokidar won't reliably pick up files created in a directory that didn't
    // exist when the watch began, so ensure it's there first.
    fs.mkdirSync(opts.dataPath, { recursive: true });

    // On Windows, expand 8.3 short names (e.g. RUNNER~1) in the watch root:
    // libuv's fs-event watcher asserts — a native crash — when the watched
    // root's spelling differs from the long-form paths events report. This is
    // a one-time, root-only exception to the no-realpath rule (which is about
    // per-document identity); if even the root can't be resolved, keep the
    // lexical spelling and let the watcher try.
    /* c8 ignore start -- only reachable on win32; exercised by Windows CI */
    if (process.platform === 'win32') {
        try {
            opts.dataPath = fs.realpathSync.native(opts.dataPath);
        } catch {
            // Fall through with the lexical spelling.
        }
    }
    /* c8 ignore stop */

    // 'idle' means the whole catalog is quiescent, not just the queue — the
    // queue can momentarily drain while chokidar is still enumerating the
    // initial sweep, and that doesn't count.
    let sweepDone = false;

    // `watch: false` builds a persistent index that updates ONLY when the caller
    // drives reindex() — no chokidar, so the index never changes on its own.
    // It's the live LevelDB path minus the watcher: exact materialization and
    // real staleness, but with the clock in the caller's hand. Nothing sweeps in
    // the initial contents, so a document written before its reindex() (or before
    // any reindex at all) simply isn't indexed yet — which is the point: a
    // caller can reproduce eventual-consistency lag deterministically. With no
    // sweep to wait for, the catalog is 'ready' immediately, so queue-driven
    // 'idle' can fire from the first reindex.
    let watcher = null;
    if (opts.watch) {
        // Passed through verbatim — the escape hatch for watcher tuning like
        // awaitWriteFinish. Deliberately not defaulted: awaitWriteFinish holds
        // initial-scan add events past chokidar's 'ready', which would make the
        // first 'idle' fire before pre-existing documents are indexed.
        watcher = chokidar
            .watch(opts.dataPath, opts.chokidar)
            .on('add', queueUpdate)
            .on('change', queueUpdate)
            .on('unlink', queueRemove)
            .on('error', emitError)
            .on('ready', () => {
                sweepDone = true;
                if (queue.size === 0 && queue.pending === 0) {
                    catalog.emit('idle');
                }
            });
    } else {
        sweepDone = true;
    }

    queue.on('idle', () => {
        if (sweepDone) {
            catalog.emit('idle');
        }
    });

    async function* scanIndex(indexName, iterOpts) {
        for await (const [foundKey, levelVal] of sublevels[
            indexName
        ].index.iterator(iterOpts)) {
            const relPath = foundKey[foundKey.length - 1];
            const absPath = toAbsPath(relPath);
            yield {
                key:
                    foundKey.length === 2 ? foundKey[0] : foundKey.slice(0, -1),
                path: relPath,
                indexValue: levelVal,
                read(...args) {
                    return fs.promises.readFile(absPath, ...args);
                },
                readSync(...args) {
                    return fs.readFileSync(absPath, ...args);
                },
            };
        }
    }

    const indexApis = Object.fromEntries(
        Object.keys(indexDbs).map((indexName) => [
            indexName,
            {
                async get(key) {
                    let result = null;

                    for await (const match of this.getMany(key)) {
                        if (result) {
                            throw new Error(
                                'Multiple matches for ' +
                                    JSON.stringify(key) +
                                    ' in index ' +
                                    JSON.stringify(indexName) +
                                    ': ' +
                                    result.path +
                                    ', ' +
                                    match.path,
                            );
                        }

                        result = match;
                    }

                    return result;
                },
                async *getMany(queryKey) {
                    assertNoUndefined(queryKey, 'query key');
                    queryKey = normalizeKey(queryKey);
                    yield* scanIndex(indexName, {
                        gte: [...queryKey, KEY_BOTTOM],
                        lte: [...queryKey, KEY_TOP],
                    });
                },

                // Range scan over emitted keys. Bounds inherit getMany's
                // prefix semantics: each bound addresses a key's whole
                // subtree, so gte/lte include the bounding key's subtree
                // while gt/lt skip past it entirely. Omitted bounds are
                // open ends; getRange() with no bounds scans the whole
                // index. reverse walks the range high-to-low; limit caps
                // the number of entries yielded (per emitted entry, not
                // per distinct key), and applies after reversal.
                async *getRange(range = {}) {
                    const iterOpts = {};

                    // A top-level undefined bound just means "omitted";
                    // undefined nested inside an array bound is the
                    // sentinel hazard.
                    for (const bound of ['gt', 'gte', 'lt', 'lte']) {
                        if (range[bound] !== undefined) {
                            assertNoUndefined(range[bound], 'range bound');
                        }
                    }

                    if (range.gte !== undefined) {
                        iterOpts.gte = [...normalizeKey(range.gte), KEY_BOTTOM];
                    }
                    if (range.gt !== undefined) {
                        iterOpts.gt = [...normalizeKey(range.gt), KEY_TOP];
                    }
                    if (range.lte !== undefined) {
                        iterOpts.lte = [...normalizeKey(range.lte), KEY_TOP];
                    }
                    if (range.lt !== undefined) {
                        iterOpts.lt = [...normalizeKey(range.lt), KEY_BOTTOM];
                    }
                    if (range.reverse !== undefined) {
                        iterOpts.reverse = range.reverse;
                    }
                    if (range.limit !== undefined) {
                        iterOpts.limit = range.limit;
                    }

                    yield* scanIndex(indexName, iterOpts);
                },

                // Documents quarantined because process() threw, as
                // recorded at the time of the failure.
                async *problems() {
                    for await (const [path, record] of sublevels[
                        indexName
                    ].problemDocuments.iterator()) {
                        yield { path, ...record };
                    }
                },
            },
        ]),
    );

    const catalog = Object.assign(new EventEmitter(), {
        indexes: indexApis,
        close: async () => {
            if (watcher) await watcher.close();
            await queue.onIdle();
            await Promise.all(Object.values(indexDbs).map((db) => db.close()));
        },
        dataPath: opts.dataPath,
        indexPath: opts.indexPath,

        // "This document changed — do the usual thing for it, now." Same
        // handling as a watcher event, except that its mtime doesn't matter.
        // That includes shouldIndex: a filtered
        // document is left alone and this resolves false. Goes through the
        // same queue as watcher-driven updates (so no race) and is
        // idempotent with them. A missing file means "removed". Takes a
        // dataPath-relative or absolute path. Resolves true if the document
        // was processed.
        async reindex(path) {
            const relPath = toRelPath(path);
            if (relPath.startsWith('..') || pathLib.isAbsolute(relPath)) {
                throw new Error('reindex path is outside dataPath: ' + path);
            }

            let stats;
            try {
                stats = await retryingEperm(() =>
                    fs.promises.stat(toAbsPath(relPath)),
                );
            } catch (e) {
                if (e.code === 'ENOENT') {
                    // Gone: mirror the watcher's unlink path, which consults
                    // shouldIndex without stats.
                    if (!opts.shouldIndex(relPath)) {
                        return false;
                    }
                    await queueFileUpdate(relPath, true);
                    return true;
                }
                throw e;
            }

            if (!opts.shouldIndex(relPath, stats)) {
                return false;
            }
            await queueFileUpdate(relPath, false, stats, true);
            return true;
        },
    });

    attachCatalogsAlias(catalog, indexApis);

    return catalog;
}

// Deprecated alias for `indexes`, kept for backward compatibility with
// existing projects.
function attachCatalogsAlias(catalog, indexApis) {
    Object.defineProperty(catalog, 'catalogs', {
        enumerable: false,
        get() {
            if (!warnedCatalogs) {
                warnedCatalogs = true;
                process.emitWarning(
                    'catalog.catalogs is deprecated; use catalog.indexes ' +
                        'instead.',
                    'DeprecationWarning',
                );
            }
            return indexApis;
        },
    });
}

function buildKey(id, x) {
    return [...normalizeKey(x), id];
}

function normalizeKey(x) {
    return Array.isArray(x) ? x : [x];
}

// --- inline mode -----------------------------------------------------------
//
// A catalog with no stored index: each query walks the collection and runs
// process() in memory. No LevelDB, no watcher, and no exclusive lock, so a
// short-lived utility can run beside a live catalog over the same documents.
//
// The results are the ones a stored index would give. That is not a coincidence
// to be maintained by hand: entries are keyed by the same
// charwise.encode([...emittedKey, path]) a stored index writes, and charwise
// encodings compare lexicographically in charwise order, so the same bounds and
// the same sentinels reproduce the same ordering and the same subtree
// semantics.

// Yields dataPath-relative paths of the documents shouldIndex accepts. Uses
// stat rather than the dirent so symlinks resolve, and so shouldIndex is handed
// the same kind of stats a watcher event carries.
async function* walkDocuments(dir, opts, toRelPath) {
    let dirEntries;
    try {
        dirEntries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) {
        if (e.code === 'ENOENT') {
            return;
        }
        throw e;
    }

    for (const dirEntry of dirEntries) {
        const absPath = pathLib.join(dir, dirEntry.name);

        if (dirEntry.isDirectory()) {
            yield* walkDocuments(absPath, opts, toRelPath);
            continue;
        }

        let stats;
        try {
            stats = await fs.promises.stat(absPath);
        } catch (e) {
            // Vanished mid-walk, or a broken symlink; either way, not a
            // document.
            if (e.code === 'ENOENT') {
                continue;
            }
            throw e;
        }

        if (!stats.isFile()) {
            continue;
        }

        const relPath = toRelPath(absPath);
        if (opts.shouldIndex(relPath, stats)) {
            yield relPath;
        }
    }
}

async function scanCollection(config, opts, toRelPath, toAbsPath) {
    // Keyed by encoded stored key, so a document emitting one key twice
    // collapses to its last value — both emits would be the same LevelDB key.
    const byKey = new Map();
    const problems = [];

    for await (const relPath of walkDocuments(opts.dataPath, opts, toRelPath)) {
        const absPath = toAbsPath(relPath);

        let content;
        try {
            content = await fs.promises.readFile(absPath);
        } catch (e) {
            if (e.code === 'ENOENT') {
                continue;
            }
            throw e;
        }

        const emitted = [];
        try {
            await config.process(
                content,
                (k, v) => {
                    assertNoUndefined(k, 'emitted key');
                    emitted.push([normalizeKey(k), v]);
                },
                { path: relPath },
            );
        } catch (e) {
            // Quarantine is all-or-nothing here too: whatever this document
            // emitted before throwing is discarded.
            problems.push({
                path: relPath,
                at: new Date().toISOString(),
                message: e.message,
                stack: e.stack,
            });
            continue;
        }

        for (const [key, indexValue] of emitted) {
            const encoded = charwise.encode([...key, relPath]);
            byKey.set(encoded, {
                encoded,
                // A single-element key reports as the scalar itself, which is
                // what unpacking a stored key produces.
                key: key.length === 1 ? key[0] : key,
                path: relPath,
                indexValue,
                absPath,
            });
        }
    }

    // Encodings are unique after the dedupe above, so a two-way compare
    // suffices to put them in charwise order.
    const entries = [...byKey.values()].sort((a, b) =>
        a.encoded < b.encoded ? -1 : 1,
    );
    return { entries, problems };
}

function withinBounds(encoded, bounds) {
    if (bounds.gte !== undefined && encoded < bounds.gte) return false;
    if (bounds.gt !== undefined && encoded <= bounds.gt) return false;
    if (bounds.lte !== undefined && encoded > bounds.lte) return false;
    if (bounds.lt !== undefined && encoded >= bounds.lt) return false;
    return true;
}

async function* scanRange(config, opts, toRelPath, toAbsPath, bounds, page) {
    const { entries } = await scanCollection(
        config,
        opts,
        toRelPath,
        toAbsPath,
    );

    let selected = entries.filter((e) => withinBounds(e.encoded, bounds));
    if (page.reverse) {
        selected.reverse();
    }
    if (page.limit !== undefined) {
        selected = selected.slice(0, page.limit);
    }

    for (const entry of selected) {
        yield {
            key: entry.key,
            path: entry.path,
            indexValue: entry.indexValue,
            read(...args) {
                return fs.promises.readFile(entry.absPath, ...args);
            },
            readSync(...args) {
                return fs.readFileSync(entry.absPath, ...args);
            },
        };
    }
}

function inlineCatalog(indexes, opts, toRelPath, toAbsPath) {
    const indexApis = Object.fromEntries(
        Object.entries(indexes).map(([indexName, config]) => [
            indexName,
            {
                async get(key) {
                    let result = null;

                    for await (const match of this.getMany(key)) {
                        if (result) {
                            throw new Error(
                                'Multiple matches for ' +
                                    JSON.stringify(key) +
                                    ' in index ' +
                                    JSON.stringify(indexName) +
                                    ': ' +
                                    result.path +
                                    ', ' +
                                    match.path,
                            );
                        }

                        result = match;
                    }

                    return result;
                },

                async *getMany(queryKey) {
                    assertNoUndefined(queryKey, 'query key');
                    const key = normalizeKey(queryKey);
                    yield* scanRange(
                        config,
                        opts,
                        toRelPath,
                        toAbsPath,
                        {
                            gte: charwise.encode([...key, KEY_BOTTOM]),
                            lte: charwise.encode([...key, KEY_TOP]),
                        },
                        {},
                    );
                },

                async *getRange(range = {}) {
                    const bounds = {};

                    for (const bound of ['gt', 'gte', 'lt', 'lte']) {
                        if (range[bound] !== undefined) {
                            assertNoUndefined(range[bound], 'range bound');
                        }
                    }

                    if (range.gte !== undefined) {
                        bounds.gte = charwise.encode([
                            ...normalizeKey(range.gte),
                            KEY_BOTTOM,
                        ]);
                    }
                    if (range.gt !== undefined) {
                        bounds.gt = charwise.encode([
                            ...normalizeKey(range.gt),
                            KEY_TOP,
                        ]);
                    }
                    if (range.lte !== undefined) {
                        bounds.lte = charwise.encode([
                            ...normalizeKey(range.lte),
                            KEY_TOP,
                        ]);
                    }
                    if (range.lt !== undefined) {
                        bounds.lt = charwise.encode([
                            ...normalizeKey(range.lt),
                            KEY_BOTTOM,
                        ]);
                    }

                    yield* scanRange(
                        config,
                        opts,
                        toRelPath,
                        toAbsPath,
                        bounds,
                        { reverse: range.reverse, limit: range.limit },
                    );
                },

                // Nothing is quarantined persistently here, so this reports
                // what fails right now rather than what was recorded when it
                // first failed. For the same reason no 'problem' or 'resolved'
                // events are emitted: there is no stored state to transition.
                async *problems() {
                    const { problems } = await scanCollection(
                        config,
                        opts,
                        toRelPath,
                        toAbsPath,
                    );
                    yield* problems;
                },
            },
        ]),
    );

    const catalog = Object.assign(new EventEmitter(), {
        indexes: indexApis,

        close: async () => {},

        dataPath: opts.dataPath,

        // No index databases exist, so there is no location to report.
        indexPath: undefined,

        // Queries already read the current state of every document, so there
        // is nothing to fold in. Still resolves the same boolean a stored
        // catalog would, so callers need not know which mode they are in.
        async reindex(path) {
            const relPath = toRelPath(path);
            if (relPath.startsWith('..') || pathLib.isAbsolute(relPath)) {
                throw new Error('reindex path is outside dataPath: ' + path);
            }

            let stats;
            try {
                stats = await retryingEperm(() =>
                    fs.promises.stat(toAbsPath(relPath)),
                );
            } catch (e) {
                if (e.code === 'ENOENT') {
                    return opts.shouldIndex(relPath);
                }
                throw e;
            }
            return opts.shouldIndex(relPath, stats);
        },
    });

    attachCatalogsAlias(catalog, indexApis);

    // There is no sweep and no queue, so the catalog is quiescent from the
    // start. Emitting once on the next tick keeps `await once(catalog,
    // 'idle')` working as the ready signal it is in live mode.
    setImmediate(() => catalog.emit('idle'));

    return catalog;
}
