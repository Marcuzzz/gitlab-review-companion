// @ts-check
"use strict";

/**
 * GitLab Review Companion
 *
 * Works next to the GitLab Workflow extension (gitlab.gitlab-workflow), which
 * serves the files of a merge request under review as `gl-review:` URIs:
 *   path  = the repository-relative file path ("/docs/user-manual/index.md")
 *   query = JSON {changeType, commit, exists, mrId, projectId, repositoryRoot}
 *           with its keys sorted.
 *
 * 1. Images in Markdown previews: VS Code's preview can't load a relative image
 *    of a `gl-review:` document (it answers 401). A markdown-it plugin replaces
 *    such an image's src by a data: URI, read through the gl-review file system
 *    (from GitLab), or else from git, or else from the working tree.
 * 2. "Open Text Editor and Preview (2 windows)": the file in a text editor with
 *    its Markdown preview beside it.
 * 3. "Filter Merge Request Files": a type-to-filter list of the files the MR
 *    changes; picking one opens its diff, as the GitLab sidebar does.
 */

const vscode = require("vscode");
const path = require("path");
const fs = require("fs");
const { execFile } = require("child_process");

const REVIEW_SCHEME = "gl-review";
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const RETRY_FAILED_AFTER_MS = 30 * 1000;

/** @type {Record<string, string>} */
const IMAGE_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".bmp": "image/bmp",
    ".ico": "image/x-icon",
    ".avif": "image/avif",
};

/**
 * @typedef {object} ReviewQuery
 * @property {string} commit
 * @property {string} exists      "1" or ""
 * @property {string} repositoryRoot
 * @property {number | string} projectId
 * @property {number | string} mrId
 * @property {string} changeType  "added" | "deleted" | "renamed" | "modified"
 */

/**
 * @typedef {object} MrContext
 * @property {ReviewQuery} base
 * @property {ReviewQuery} head
 * @property {string | undefined} iid
 */

/** @type {vscode.OutputChannel | undefined} */
let output;

/** @param {string} message */
function log(message) {
    output?.appendLine(`[${new Date().toISOString()}] ${message}`);
}

/** @param {unknown} err */
function errorText(err) {
    if (err instanceof Error) {
        return err.message;
    }
    return String(err);
}

// ---------------------------------------------------------------------------
// gl-review URIs
// ---------------------------------------------------------------------------

/**
 * @param {vscode.Uri} uri
 * @returns {ReviewQuery | undefined}
 */
function parseReviewQuery(uri) {
    if (uri.scheme !== REVIEW_SCHEME) {
        return undefined;
    }
    try {
        /** @type {unknown} */
        const q = JSON.parse(uri.query);
        if (q && typeof q === "object" && "commit" in q && "repositoryRoot" in q) {
            return /** @type {ReviewQuery} */ (q);
        }
    } catch {
        // not a GitLab review URI we understand
    }
    return undefined;
}

/**
 * The query string as GitLab Workflow writes it: JSON with sorted keys.
 * @param {ReviewQuery} q
 */
function stringifyReviewQuery(q) {
    return JSON.stringify(q, Object.keys(q).sort());
}

/**
 * @param {string} repoPath  repository-relative, with or without leading "/"
 * @param {ReviewQuery} q
 */
function makeReviewUri(repoPath, q) {
    const p = repoPath.startsWith("/") ? repoPath : `/${repoPath}`;
    return vscode.Uri.file(p).with({ scheme: REVIEW_SCHEME, query: stringifyReviewQuery(q) });
}

// ---------------------------------------------------------------------------
// 1. Images in the Markdown preview of gl-review documents
// ---------------------------------------------------------------------------

/** key "<commit>:<path>" → data URI, or a failure time */
/** @type {Map<string, {dataUri?: string, failedAt?: number, loading?: Promise<void>}>} */
const imageCache = new Map();

/** The last gl-review Markdown document that was shown, for when markdown-it's env doesn't name one. */
/** @type {vscode.Uri | undefined} */
let lastReviewMarkdown;

/** @type {NodeJS.Timeout | undefined} */
let refreshTimer;

function scheduleRefresh() {
    if (refreshTimer) {
        clearTimeout(refreshTimer);
    }
    refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        vscode.commands.executeCommand("markdown.preview.refresh").then(undefined, (err) => {
            log(`markdown.preview.refresh failed: ${errorText(err)}`);
        });
    }, 150);
}

/**
 * @param {unknown} env  markdown-it's env, which VS Code fills with currentDocument
 * @returns {vscode.Uri | undefined}
 */
function reviewDocumentOf(env) {
    if (env && typeof env === "object" && "currentDocument" in env) {
        const cur = /** @type {{currentDocument: unknown}} */ (env).currentDocument;
        /** @type {vscode.Uri | undefined} */
        let uri;
        if (cur instanceof vscode.Uri) {
            uri = cur;
        } else if (typeof cur === "string") {
            uri = vscode.Uri.parse(cur);
        } else if (cur && typeof cur === "object" && "scheme" in cur) {
            uri = vscode.Uri.from(/** @type {{scheme: string, path: string, query?: string}} */ (cur));
        }
        if (uri) {
            return uri.scheme === REVIEW_SCHEME ? uri : undefined;
        }
    }
    return lastReviewMarkdown;
}

/**
 * The repository path of an image src relative to the document, or undefined
 * for a src that isn't a relative local path (http:, data:, #anchor, …).
 * @param {string} src
 * @param {string} docPath
 */
function resolveImagePath(src, docPath) {
    if (!src || src.startsWith("#") || src.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(src)) {
        return undefined;
    }
    const clean = src.replace(/[?#].*$/, "");
    let decoded = clean;
    try {
        decoded = decodeURIComponent(clean);
    } catch {
        // keep it as written
    }
    if (decoded.startsWith("/")) {
        return path.posix.normalize(decoded);
    }
    return path.posix.normalize(path.posix.join(path.posix.dirname(docPath), decoded));
}

/**
 * @param {string} repositoryRoot
 * @param {string[]} args
 * @returns {Promise<Buffer>}
 */
function gitBuffer(repositoryRoot, args) {
    return new Promise((resolve, reject) => {
        execFile(
            "git",
            args,
            { cwd: repositoryRoot, encoding: "buffer", maxBuffer: MAX_IMAGE_BYTES * 2 },
            (err, stdout) => (err ? reject(err) : resolve(stdout)),
        );
    });
}

/**
 * Reads an image of the reviewed commit: through GitLab Workflow's gl-review
 * file system first (works when the commit isn't fetched), then `git show`,
 * then the working tree.
 * @param {vscode.Uri} docUri
 * @param {ReviewQuery} q
 * @param {string} imagePath
 * @returns {Promise<Uint8Array>}
 */
async function readReviewImage(docUri, q, imagePath) {
    /** @type {string[]} */
    const failures = [];
    try {
        const imgUri = makeReviewUri(imagePath, { ...q, exists: "1" });
        return await vscode.workspace.fs.readFile(imgUri);
    } catch (err) {
        failures.push(`gl-review: ${errorText(err)}`);
    }
    try {
        return await gitBuffer(q.repositoryRoot, ["show", `${q.commit}:${imagePath.replace(/^\//, "")}`]);
    } catch (err) {
        failures.push(`git show: ${errorText(err)}`);
    }
    try {
        return await fs.promises.readFile(path.join(q.repositoryRoot, imagePath));
    } catch (err) {
        failures.push(`working tree: ${errorText(err)}`);
    }
    throw new Error(`${imagePath} (for ${docUri.path}): ${failures.join("; ")}`);
}

/**
 * Starts loading an image into the cache; refreshes the preview when done.
 * @param {string} key
 * @param {vscode.Uri} docUri
 * @param {ReviewQuery} q
 * @param {string} imagePath
 */
function loadImage(key, docUri, q, imagePath) {
    const loading = (async () => {
        try {
            const bytes = await readReviewImage(docUri, q, imagePath);
            if (bytes.byteLength > MAX_IMAGE_BYTES) {
                throw new Error(`${imagePath} is larger than ${MAX_IMAGE_BYTES} bytes`);
            }
            const mime = IMAGE_MIME[path.posix.extname(imagePath).toLowerCase()] ?? "application/octet-stream";
            const dataUri = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
            imageCache.set(key, { dataUri });
            scheduleRefresh();
        } catch (err) {
            log(`image not loaded: ${errorText(err)}`);
            imageCache.set(key, { failedAt: Date.now() });
        }
    })();
    imageCache.set(key, { loading });
}

/**
 * @param {{attrGet(name: string): string | null, attrSet(name: string, value: string): void}} token
 * @param {vscode.Uri} docUri
 * @param {ReviewQuery} q
 */
function rewriteImageToken(token, docUri, q) {
    const src = token.attrGet("src");
    if (!src) {
        return;
    }
    const imagePath = resolveImagePath(src, docUri.path);
    if (!imagePath) {
        return;
    }
    const key = `${q.commit}:${imagePath}`;
    const entry = imageCache.get(key);
    if (entry?.dataUri) {
        token.attrSet("src", entry.dataUri);
        return;
    }
    if (entry?.loading) {
        return;
    }
    if (entry?.failedAt && Date.now() - entry.failedAt < RETRY_FAILED_AFTER_MS) {
        return;
    }
    loadImage(key, docUri, q, imagePath);
}

/**
 * The markdown-it plugin (contributes "markdown.markdownItPlugins").
 * @param {import("markdown-it")} md
 */
function extendMarkdownIt(md) {
    md.core.ruler.push("gl_review_images", (state) => {
        const docUri = reviewDocumentOf(state.env);
        const q = docUri && parseReviewQuery(docUri);
        if (!docUri || !q) {
            return false;
        }
        for (const block of state.tokens) {
            if (block.type !== "inline" || !block.children) {
                continue;
            }
            for (const child of block.children) {
                if (child.type === "image") {
                    rewriteImageToken(child, docUri, q);
                }
            }
        }
        return false;
    });
    return md;
}

/** @param {vscode.TextDocument | undefined} doc */
function rememberReviewMarkdown(doc) {
    if (doc && doc.uri.scheme === REVIEW_SCHEME && doc.languageId === "markdown") {
        lastReviewMarkdown = doc.uri;
    }
}

// ---------------------------------------------------------------------------
// 2. Text editor + preview side by side
// ---------------------------------------------------------------------------

/** @returns {vscode.Uri | undefined} */
function activeDocumentUri() {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    if (input instanceof vscode.TabInputTextDiff) {
        return input.modified;
    }
    if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom) {
        return input.uri;
    }
    return vscode.window.activeTextEditor?.document.uri;
}

/** @param {vscode.Uri | undefined} uriArg */
async function openEditorAndPreview(uriArg) {
    const uri = uriArg instanceof vscode.Uri ? uriArg : activeDocumentUri();
    if (!uri) {
        vscode.window.showInformationMessage("Open a Markdown file first.");
        return;
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    rememberReviewMarkdown(doc);
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Active, preview: false });
    await vscode.commands.executeCommand("markdown.showPreviewToSide", uri);
}

// ---------------------------------------------------------------------------
// 3. Filter the merge request's files
// ---------------------------------------------------------------------------

/**
 * The MR of the active diff tab, or else of any open gl-review diff tab.
 * @returns {MrContext | undefined}
 */
function findMrContext() {
    const groups = vscode.window.tabGroups;
    const tabs = [groups.activeTabGroup.activeTab, ...groups.all.flatMap((g) => g.tabs)];
    /** @type {string | undefined} */
    let activeMrId;
    const active = groups.activeTabGroup.activeTab?.input;
    if (active instanceof vscode.TabInputText) {
        activeMrId = String(parseReviewQuery(active.uri)?.mrId ?? "");
    }
    for (const tab of tabs) {
        if (!tab || !(tab.input instanceof vscode.TabInputTextDiff)) {
            continue;
        }
        const base = parseReviewQuery(tab.input.original);
        const head = parseReviewQuery(tab.input.modified);
        if (!base || !head) {
            continue;
        }
        if (activeMrId && String(head.mrId) !== activeMrId) {
            continue;
        }
        const iid = /\(!(\d+)\)\s*$/.exec(tab.label)?.[1];
        return { base, head, iid };
    }
    return undefined;
}

/**
 * @param {string} repositoryRoot
 * @param {string} base
 * @param {string} head
 * @returns {Promise<{status: string, oldPath: string, newPath: string}[]>}
 */
async function changedFiles(repositoryRoot, base, head) {
    const out = (await gitBuffer(repositoryRoot, ["diff", "--name-status", "-M", "-z", base, head])).toString("utf8");
    const parts = out.split("\0").filter((p) => p !== "");
    /** @type {{status: string, oldPath: string, newPath: string}[]} */
    const files = [];
    for (let i = 0; i < parts.length; ) {
        const status = parts[i++];
        if (status.startsWith("R") || status.startsWith("C")) {
            const oldPath = parts[i++];
            const newPath = parts[i++];
            files.push({ status: status[0], oldPath, newPath });
        } else {
            const p = parts[i++];
            files.push({ status: status[0], oldPath: p, newPath: p });
        }
    }
    return files;
}

/** @type {Record<string, {changeType: string, icon: string, text: string}>} */
const STATUS = {
    A: { changeType: "added", icon: "diff-added", text: "added" },
    D: { changeType: "deleted", icon: "diff-removed", text: "deleted" },
    R: { changeType: "renamed", icon: "diff-renamed", text: "renamed" },
    C: { changeType: "added", icon: "diff-added", text: "copied" },
    M: { changeType: "modified", icon: "diff-modified", text: "modified" },
};

async function filterMrFiles() {
    const ctx = findMrContext();
    if (!ctx) {
        vscode.window.showInformationMessage(
            "Open a file of the merge request from the GitLab sidebar first (its diff tab names the MR).",
        );
        return;
    }
    const { base, head, iid } = ctx;
    /** @type {{status: string, oldPath: string, newPath: string}[]} */
    let files;
    try {
        files = await changedFiles(head.repositoryRoot, base.commit, head.commit);
    } catch (err) {
        const choice = await vscode.window.showErrorMessage(
            `Couldn't list the merge request's files with git (are its commits fetched?): ${errorText(err)}`,
            "Fetch and retry",
        );
        if (choice === "Fetch and retry") {
            try {
                await gitBuffer(head.repositoryRoot, ["fetch", "--quiet", "origin"]);
                await filterMrFiles();
            } catch (fetchErr) {
                vscode.window.showErrorMessage(`git fetch failed: ${errorText(fetchErr)}`);
            }
        }
        return;
    }

    /** @typedef {vscode.QuickPickItem & {file: {status: string, oldPath: string, newPath: string}}} FileItem */
    /** @type {FileItem[]} */
    const items = files.map((file) => {
        const st = STATUS[file.status] ?? STATUS.M;
        const dir = path.posix.dirname(file.newPath);
        return {
            label: `$(${st.icon}) ${path.posix.basename(file.newPath)}`,
            description: dir === "." ? "" : dir,
            detail: file.status === "R" ? `renamed from ${file.oldPath}` : undefined,
            file,
        };
    });

    const title = `Merge request${iid ? ` !${iid}` : ""}: ${files.length} changed files`;
    const qp = vscode.window.createQuickPick();
    qp.title = title;
    qp.placeholder = "Filter by name or folder, or by pattern: *.md   *.md,*.png   docs/**/*.png   *.md !research";
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.items = items;

    qp.onDidChangeValue((value) => {
        const filter = parseFileFilter(value);
        if (!filter) {
            // plain text: VS Code's own fuzzy filter
            qp.title = title;
            qp.items = items;
            return;
        }
        const matched = items.filter((item) => filter(item.file.newPath) || (item.file.oldPath !== item.file.newPath && filter(item.file.oldPath)));
        qp.title = `${title} · ${matched.length} match`;
        // alwaysShow: these are already filtered, so the fuzzy filter must not hide them
        qp.items = matched.map((item) => ({ ...item, alwaysShow: true }));
    });

    const pick = await new Promise((resolve) => {
        qp.onDidAccept(() => {
            resolve(/** @type {FileItem | undefined} */ (qp.selectedItems[0]));
            qp.hide();
        });
        qp.onDidHide(() => resolve(undefined));
        qp.show();
    });
    qp.dispose();
    if (!pick) {
        return;
    }
    await openMrFile(pick.file, base, head, iid);
}

/**
 * A glob as a case-insensitive regex: `**` any folders, `*` within a name,
 * `?` one character, `{a,b}` either.
 * @param {string} glob
 */
function globToRegExp(glob) {
    let re = "";
    let braces = 0;
    for (let i = 0; i < glob.length; i++) {
        const ch = glob[i];
        if (ch === "*") {
            if (glob[i + 1] === "*") {
                i++;
                if (glob[i + 1] === "/") {
                    i++;
                    re += "(?:.*/)?";
                } else {
                    re += ".*";
                }
            } else {
                re += "[^/]*";
            }
        } else if (ch === "?") {
            re += "[^/]";
        } else if (ch === "{") {
            braces++;
            re += "(?:";
        } else if (ch === "}" && braces > 0) {
            braces--;
            re += ")";
        } else if (ch === "," && braces > 0) {
            re += "|";
        } else {
            re += ch.replace(/[.+^$()|[\]\\]/g, "\\$&");
        }
    }
    return new RegExp(`^${re}$`, "i");
}

/**
 * Splits on spaces, and on commas outside braces.
 * @param {string} value
 */
function splitTerms(value) {
    /** @type {string[]} */
    const terms = [];
    let cur = "";
    let depth = 0;
    for (const ch of value) {
        if (ch === "{") depth++;
        if (ch === "}") depth = Math.max(0, depth - 1);
        if (/\s/.test(ch) || (ch === "," && depth === 0)) {
            if (cur) terms.push(cur);
            cur = "";
        } else {
            cur += ch;
        }
    }
    if (cur) terms.push(cur);
    return terms;
}

/**
 * The filter for a value with a pattern in it (`*`, `?`, `{`, or a `!` term),
 * or undefined for plain text, which the quick pick filters itself.
 *
 * - Patterns (`*.md`, `docs/**\/*.png`): a file matching any of them. A
 *   pattern without "/" matches the file name, one with "/" the path from the
 *   repository root or from any folder in it.
 * - Plain words next to patterns: each must occur in the path.
 * - `!term`: leaves out the files that match it (a pattern or a word).
 * @param {string} value
 * @returns {((p: string) => boolean) | undefined}
 */
function parseFileFilter(value) {
    const terms = splitTerms(value.trim());
    const isPattern = (/** @type {string} */ t) => /[*?{]/.test(t);
    if (!terms.some((t) => isPattern(t) || (t.startsWith("!") && t.length > 1))) {
        return undefined;
    }
    /** @param {string} term */
    const matcher = (term) => {
        if (!isPattern(term)) {
            const word = term.toLowerCase();
            return (/** @type {string} */ p) => p.toLowerCase().includes(word);
        }
        const re = globToRegExp(term.replace(/^\//, ""));
        if (term.includes("/")) {
            return (/** @type {string} */ p) => {
                const parts = p.split("/");
                return parts.some((_, i) => re.test(parts.slice(i).join("/")));
            };
        }
        return (/** @type {string} */ p) => re.test(path.posix.basename(p));
    };
    const patterns = [];
    const words = [];
    const excludes = [];
    for (const t of terms) {
        if (t.startsWith("!")) {
            if (t.length > 1) excludes.push(matcher(t.slice(1)));
        } else if (isPattern(t)) {
            patterns.push(matcher(t));
        } else {
            words.push(matcher(t));
        }
    }
    return (p) =>
        (patterns.length === 0 || patterns.some((m) => m(p))) &&
        words.every((m) => m(p)) &&
        !excludes.some((m) => m(p));
}

/**
 * Opens a file's diff the way GitLab Workflow's sidebar does.
 * @param {{status: string, oldPath: string, newPath: string}} file
 * @param {ReviewQuery} base
 * @param {ReviewQuery} head
 * @param {string | undefined} iid
 */
async function openMrFile(file, base, head, iid) {
    const st = STATUS[file.status] ?? STATUS.M;
    const common = { repositoryRoot: head.repositoryRoot, projectId: head.projectId, mrId: head.mrId, changeType: st.changeType };
    const baseUri = makeReviewUri(file.oldPath, { ...common, commit: base.commit, exists: file.status === "A" || file.status === "C" ? "" : "1" });
    const headUri = makeReviewUri(file.newPath, { ...common, commit: head.commit, exists: file.status === "D" ? "" : "1" });
    const isMedia = path.posix.extname(file.newPath).toLowerCase() in IMAGE_MIME;
    if (isMedia && (file.status === "A" || file.status === "D")) {
        await vscode.commands.executeCommand("vscode.open", file.status === "D" ? baseUri : headUri);
        return;
    }
    const title = `${path.posix.basename(file.newPath)}${iid ? ` (!${iid})` : ""}`;
    await vscode.commands.executeCommand("vscode.diff", baseUri, headUri, title);
}

/**
 * Filters a GitLab sidebar tree in place, with VS Code's own tree find in
 * filter mode (rows that don't match are hidden). An extension can't change
 * another extension's tree, but the workbench's find works on any tree.
 * @param {string} viewId
 */
async function filterTree(viewId) {
    await vscode.commands.executeCommand(`${viewId}.focus`);
    await vscode.commands.executeCommand("list.find");
    const mode = vscode.workspace.getConfiguration("workbench.list").get("defaultFindMode");
    if (mode !== "filter") {
        // the find box opens in highlight mode: switch this one to filter
        await vscode.commands.executeCommand("list.toggleFindMode");
    }
}

// ---------------------------------------------------------------------------

/** @param {vscode.ExtensionContext} context */
function activate(context) {
    output = vscode.window.createOutputChannel("GitLab Review Companion");
    context.subscriptions.push(
        output,
        vscode.commands.registerCommand("glReviewCompanion.openEditorAndPreview", openEditorAndPreview),
        vscode.commands.registerCommand("glReviewCompanion.filterMrFiles", filterMrFiles),
        ...["issuesAndMrs", "currentBranchInfo"].map((viewId) =>
            vscode.commands.registerCommand(`glReviewCompanion.filterTree.${viewId}`, () => filterTree(viewId)),
        ),
        vscode.commands.registerCommand("glReviewCompanion.reloadImages", () => {
            imageCache.clear();
            scheduleRefresh();
        }),
        vscode.window.onDidChangeActiveTextEditor((editor) => rememberReviewMarkdown(editor?.document)),
        vscode.workspace.onDidOpenTextDocument(rememberReviewMarkdown),
    );
    rememberReviewMarkdown(vscode.window.activeTextEditor?.document);
    return { extendMarkdownIt };
}

function deactivate() {
    if (refreshTimer) {
        clearTimeout(refreshTimer);
    }
}

module.exports = { activate, deactivate, _test: { parseFileFilter } };
