import { createHash } from 'node:crypto';
import { AGENT_BROWSER_ERROR_CODES, AgentBrowserError } from './errors.js';
export const MAX_ASSET_BYTES = 32 * 1024 * 1024;
export const MAX_SNAPSHOT_NODES = 200;
export const MAX_SNAPSHOT_CHARS = 20_000;
export function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function exactKeys(value, required, optional = []) {
    if (!isRecord(value))
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'Expected an object');
    const allowed = new Set([...required, ...optional]);
    for (const key of Object.keys(value)) {
        if (!allowed.has(key))
            throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `Unknown field: ${key}`);
    }
    for (const key of required) {
        if (!Object.hasOwn(value, key))
            throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `Missing field: ${key}`);
    }
    return value;
}
export function stringValue(value, field, maxLength = 4096) {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be a non-empty string of at most ${maxLength} characters`);
    }
    return value;
}
export function optionalString(value, field, maxLength = 4096) {
    return value === undefined ? undefined : stringValue(value, field, maxLength);
}
export function titleValue(value, field = 'title') {
    if (typeof value !== 'string' || value.length > 4096) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be a string of at most 4096 characters`);
    }
    return value;
}
export function booleanValue(value, field) {
    if (typeof value !== 'boolean')
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be a boolean`);
    return value;
}
export function integerValue(value, field, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be an integer from ${minimum} through ${maximum}`);
    }
    return value;
}
export function parseHttpUrl(value) {
    const raw = stringValue(value, 'url', 8192);
    if (raw.trim() !== raw || Array.from(raw).some(character => character.charCodeAt(0) <= 0x20 || character.charCodeAt(0) === 0x7f)) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'url must not contain whitespace or control characters');
    }
    let parsed;
    try {
        parsed = new URL(raw);
    }
    catch (error) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'url must be a valid HTTP(S) URL', { cause: error });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'Only HTTP(S) navigation is allowed');
    }
    if (parsed.username || parsed.password) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'url must not contain credentials');
    }
    return { url: parsed.href, origin: parsed.origin };
}
export function sanitizeAssetName(value, mime) {
    const extension = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
    const leaf = Array.from(value ?? '').join('').split(/[\\/]/u).pop() ?? '';
    const cleaned = Array.from(leaf)
        .map(character => /[A-Za-z0-9._ -]/u.test(character) ? character : '-')
        .join('')
        .replace(/\.\./gu, '.')
        .trim()
        .slice(0, 120);
    const stem = cleaned.replace(/\.[A-Za-z0-9]{1,8}$/u, '') || 'agent-browser';
    return `${stem}.${extension}`;
}
export function stableStringify(value) {
    if (value === null || typeof value !== 'object') {
        const encoded = JSON.stringify(value);
        if (encoded === undefined)
            throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'Value is not JSON serializable');
        return encoded;
    }
    if (Array.isArray(value))
        return `[${value.map(item => stableStringify(item)).join(',')}]`;
    const record = value;
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}
export function hashAction(method, data) {
    return `sha256:${createHash('sha256').update(stableStringify({ method, data }), 'utf8').digest('hex')}`;
}
/** Must stay byte-for-byte compatible with Host navigationActionHash. */
export function navigationApprovalHash(sessionId, origin) {
    return `sha256:${createHash('sha256')
        .update('agent-browser.navigate\0', 'utf8')
        .update(sessionId, 'utf8')
        .update('\0', 'utf8')
        .update(origin, 'utf8')
        .digest('hex')}`;
}
export function validateStatus(value) {
    const status = exactKeys(value, ['sessionId', 'url', 'title', 'ready', 'revision', 'fence'], ['origin', 'control', 'generation', 'targetId']);
    const origin = optionalString(status.origin, 'origin', 2048);
    const control = status.control === undefined ? undefined : status.control;
    if (control !== undefined && control !== 'agent' && control !== 'user') {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'status.control must be agent or user');
    }
    const generation = status.generation === undefined ? undefined : integerValue(status.generation, 'generation');
    const targetId = status.targetId === undefined ? undefined : status.targetId === null ? null : stringValue(status.targetId, 'targetId', 1024);
    return {
        sessionId: stringValue(status.sessionId, 'sessionId', 1024),
        url: stringValue(status.url, 'url', 8192),
        title: titleValue(status.title),
        ready: booleanValue(status.ready, 'ready'),
        revision: integerValue(status.revision, 'revision'),
        fence: integerValue(status.fence, 'fence'),
        ...(origin === undefined ? {} : { origin }),
        ...(control === undefined ? {} : { control }),
        ...(generation === undefined ? {} : { generation }),
        ...(targetId === undefined ? {} : { targetId }),
    };
}
export function validateTakeoverResult(value) {
    const result = exactKeys(value, ['ok', 'control', 'revision', 'fence']);
    if (result.ok !== true || result.control !== 'user') {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.HOST_FAILED, 'The Host did not transfer browser control to the user');
    }
    return {
        ok: true,
        control: 'user',
        revision: integerValue(result.revision, 'revision'),
        fence: integerValue(result.fence, 'fence'),
    };
}
export function validateSnapshot(value) {
    const snapshot = exactKeys(value, ['snapshotId', 'sessionId', 'targetId', 'generation', 'revision', 'fence', 'url', 'title', 'nodes', 'truncated'], ['origin', 'createdAt', 'expiresAt', 'truncation', 'reduction', 'difference']);
    if (!Array.isArray(snapshot.nodes) || snapshot.nodes.length > MAX_SNAPSHOT_NODES) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `snapshot.nodes must contain at most ${MAX_SNAPSHOT_NODES} nodes`);
    }
    const nodes = snapshot.nodes.map((node, index) => validateNode(node, index));
    const characters = nodes.reduce((total, node) => total + (node.name?.length ?? 0) + (node.value?.length ?? 0), 0);
    if (characters > MAX_SNAPSHOT_CHARS) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `snapshot visible text exceeds ${MAX_SNAPSHOT_CHARS} characters`);
    }
    const origin = optionalString(snapshot.origin, 'origin', 2048);
    const createdAt = snapshot.createdAt === undefined ? undefined : integerValue(snapshot.createdAt, 'createdAt');
    const expiresAt = snapshot.expiresAt === undefined ? undefined : integerValue(snapshot.expiresAt, 'expiresAt');
    if (createdAt !== undefined && expiresAt !== undefined && expiresAt <= createdAt) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'snapshot expiresAt must be after createdAt');
    }
    return {
        snapshotId: stringValue(snapshot.snapshotId, 'snapshotId', 1024),
        sessionId: stringValue(snapshot.sessionId, 'sessionId', 1024),
        targetId: stringValue(snapshot.targetId, 'targetId', 1024),
        generation: integerValue(snapshot.generation, 'generation'),
        revision: integerValue(snapshot.revision, 'revision'),
        fence: integerValue(snapshot.fence, 'fence'),
        ...(origin === undefined ? {} : { origin }),
        url: stringValue(snapshot.url, 'url', 8192),
        title: titleValue(snapshot.title),
        nodes,
        truncated: booleanValue(snapshot.truncated, 'truncated'),
        ...(createdAt === undefined ? {} : { createdAt }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(snapshot.truncation === undefined ? {} : { truncation: validateTruncation(snapshot.truncation) }),
        ...(snapshot.reduction === undefined ? {} : { reduction: validateReduction(snapshot.reduction) }),
        ...(snapshot.difference === undefined ? {} : { difference: validateDifference(snapshot.difference) }),
    };
}
/**
 * 0.2.14 · 降载三件的校验。
 * 共同纪律（同 capabilities.livePreview 那条）：**Host 说错话就报错，不把字符串当真假值用**；
 * 并且这三件是"可观测性"，不得反过来长成第二个快照 ⇒ 数组一律带尺寸闸，截过就要可判读。
 */
const OBSERVABILITY_LIST_LIMIT = 128;
function optionalBoolean(value, field) {
    return value === undefined ? undefined : booleanValue(value, field);
}
function optionalInteger(value, field) {
    return value === undefined ? undefined : integerValue(value, field);
}
function stringList(value, field) {
    // 缺省当"这一路没内容"，不当"形状非法"：Host 只在有变化时填 added/removed，
    // 但**给了就必须是字符串数组**（下面照核）——两种情况要分开，否则契约脆到不能用。
    if (value === undefined)
        return { items: [], truncated: false };
    if (!Array.isArray(value)) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be an array of strings`);
    }
    const capped = value.slice(0, OBSERVABILITY_LIST_LIMIT);
    return {
        items: capped.map((item, index) => stringValue(item, `${field}[${index}]`, 512)),
        truncated: value.length > capped.length,
    };
}
function validateTruncation(value) {
    const truncation = requireRecord(value, 'truncation');
    const reason = truncation.reason;
    if (reason !== null && typeof reason !== 'string') {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'truncation.reason must be a string or null');
    }
    const limits = requireRecord(truncation.limits, 'truncation.limits');
    const dropped = truncation.dropped === undefined ? undefined : requireRecord(truncation.dropped, 'truncation.dropped');
    return {
        ...(typeof reason === 'string' ? { reason } : { reason: null }),
        limits: {
            candidates: integerValue(limits.candidates, 'truncation.limits.candidates'),
            nodes: integerValue(limits.nodes, 'truncation.limits.nodes'),
            characters: integerValue(limits.characters, 'truncation.limits.characters'),
        },
        ...(optionalInteger(truncation.candidatesTotal, 'truncation.candidatesTotal') === undefined
            ? {} : { candidatesTotal: truncation.candidatesTotal }),
        ...(optionalInteger(truncation.considered, 'truncation.considered') === undefined
            ? {} : { considered: truncation.considered }),
        ...(optionalInteger(truncation.preSweepTotal, 'truncation.preSweepTotal') === undefined
            ? {} : { preSweepTotal: truncation.preSweepTotal }),
        ...(dropped === undefined ? {} : {
            dropped: {
                hidden: optionalInteger(dropped.hidden, 'truncation.dropped.hidden') ?? 0,
                geometry: optionalInteger(dropped.geometry, 'truncation.dropped.geometry') ?? 0,
                candidateWindow: optionalInteger(dropped.candidateWindow, 'truncation.dropped.candidateWindow') ?? 0,
                nodeCap: optionalInteger(dropped.nodeCap, 'truncation.dropped.nodeCap') ?? 0,
                charCap: optionalInteger(dropped.charCap, 'truncation.dropped.charCap') ?? 0,
                ...(optionalInteger(dropped.prunedBySweep, 'truncation.dropped.prunedBySweep') === undefined
                    ? {} : { prunedBySweep: dropped.prunedBySweep }),
                // SYNC-ID-20261214 · 不可寻址节点（bnd 非整数 / 同拍重复认领同一 bnd）被挡在画面外时的账。
                ...(optionalInteger(dropped.unaddressable, 'truncation.dropped.unaddressable') === undefined
                    ? {} : { unaddressable: dropped.unaddressable }),
            },
        }),
    };
}
function validateReduction(value) {
    const reduction = requireRecord(value, 'reduction');
    const runOrder = stringList(reduction.runOrder, 'reduction.runOrder');
    const countFields = [
        'eligibleBefore', 'eligibleAfter', 'markedEmptyDisabled', 'removedEmptyDisabled', 'rescuedEmptyDisabled',
        'replacedSingleItemGroups', 'replacedRestarts', 'flattenedRedundantHierarchy',
        'mergedTextSiblingRuns', 'mergedTextMembers', 'unmergedTextRuns',
    ];
    const result = {
        applied: booleanValue(reduction.applied, 'reduction.applied'),
        reason: stringValue(reduction.reason, 'reduction.reason', 64),
        // ⚑ 执行序列必须原样可达：这条数组就是"顺序抄没抄对"的唯一盘上证据（Codex 的九元组顺序是 O 级结论），
        //   静默截掉中间一项会给出一个仍然自洽但**次序错**的账。超限宁可直接拒。
        runOrder: runOrder.items,
    };
    if (runOrder.truncated) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `reduction.runOrder must contain at most ${OBSERVABILITY_LIST_LIMIT} entries`);
    }
    for (const field of countFields) {
        const value2 = reduction[field];
        if (value2 !== undefined)
            result[field] = integerValue(value2, `reduction.${field}`);
    }
    return result;
}
function validateDifference(value) {
    const difference = requireRecord(value, 'difference');
    const lines = stringList(difference.lines, 'difference.lines');
    const added = stringList(difference.added, 'difference.added');
    const removed = stringList(difference.removed, 'difference.removed');
    const updated = difference.updated === undefined ? undefined : stringList(difference.updated, 'difference.updated');
    const budget = difference.budget === undefined ? undefined : requireRecord(difference.budget, 'difference.budget');
    return {
        available: booleanValue(difference.available, 'difference.available'),
        reason: stringValue(difference.reason, 'difference.reason', 64),
        lines: lines.items,
        added: added.items,
        removed: removed.items,
        ...(optionalInteger(difference.addedCount, 'difference.addedCount') === undefined
            ? {} : { addedCount: difference.addedCount }),
        ...(optionalInteger(difference.removedCount, 'difference.removedCount') === undefined
            ? {} : { removedCount: difference.removedCount }),
        ...(optionalInteger(difference.updatedCount, 'difference.updatedCount') === undefined
            ? {} : { updatedCount: difference.updatedCount }),
        ...(typeof difference.baseSnapshotId === 'string' ? { baseSnapshotId: difference.baseSnapshotId } : { baseSnapshotId: null }),
        ...(budget === undefined ? {} : {
            budget: {
                limit: integerValue(budget.limit, 'difference.budget.limit'),
                used: integerValue(budget.used, 'difference.budget.used'),
            },
        }),
        // 差量闸/-2 · 字节账 / 闸来源 / 更新项身份 / 交付标记 / 影子判决（全部可选 ⇒ 默认路径零变化）
        ...(updated === undefined ? {} : { updated: updated.items }),
        ...(difference.bytes === undefined ? {} : (() => {
            const b = requireRecord(difference.bytes, 'difference.bytes');
            return {
                bytes: {
                    full: integerValue(b.full, 'difference.bytes.full'),
                    diff: integerValue(b.diff, 'difference.bytes.diff'),
                    saved: integerValue(b.saved, 'difference.bytes.saved'),
                    ratioMilli: integerValue(b.ratioMilli, 'difference.bytes.ratioMilli'),
                },
            };
        })()),
        ...(difference.gate === undefined ? {} : (() => {
            const g = requireRecord(difference.gate, 'difference.gate');
            const mode = g.mode;
            if (mode !== 'byte')
                throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'difference.gate.mode is invalid');
            return {
                gate: {
                    mode: 'byte',
                    floorBytes: integerValue(g.floorBytes, 'difference.gate.floorBytes'),
                    ratioNumerator: integerValue(g.ratioNumerator, 'difference.gate.ratioNumerator'),
                    ratioDenominator: integerValue(g.ratioDenominator, 'difference.gate.ratioDenominator'),
                },
            };
        })()),
        ...(difference.shadow === undefined ? {} : (() => {
            const sh = requireRecord(difference.shadow, 'difference.shadow');
            if (sh.mode !== 'shadow')
                throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'difference.shadow.mode is invalid');
            const wouldReason = stringValue(sh.wouldReason, 'difference.shadow.wouldReason', 64);
            return { shadow: { mode: 'shadow', wouldDeliver: booleanValue(sh.wouldDeliver, 'difference.shadow.wouldDeliver'), wouldReason } };
        })()),
        ...(difference.delivered === undefined ? {} : { delivered: booleanValue(difference.delivered, 'difference.delivered') }),
        // F-07 修复轮（任务 §D-15）：`updated` 与 lines/added/removed 同走 128 尺寸闸，
        // 被截时必须计入 truncated 判据——"截过必须可判读"是本件自己写的纪律，静默少给=假账。
        ...(lines.truncated || added.truncated || removed.truncated || (updated?.truncated ?? false) ? { truncated: true } : {}),
    };
}
function requireRecord(value, field) {
    if (!isRecord(value)) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be an object`);
    }
    return value;
}
export function validateActionResult(value) {
    const result = exactKeys(value, ['ok', 'revision', 'fence'], ['snapshot']);
    return {
        ok: booleanValue(result.ok, 'ok'),
        revision: integerValue(result.revision, 'revision'),
        fence: integerValue(result.fence, 'fence'),
        ...(result.snapshot === undefined ? {} : { snapshot: validateSnapshot(result.snapshot) }),
    };
}
export function validateScreenshot(value) {
    if (!isRecord(value))
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'screenshot result must be an object');
    if (Object.hasOwn(value, 'asset')) {
        const asset = validateAsset(value.asset);
        const bytes = value.bytes;
        if (bytes !== undefined && !(bytes instanceof Uint8Array)) {
            throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'screenshot bytes must be Uint8Array');
        }
        return { asset, ...(bytes === undefined ? {} : { bytes }) };
    }
    const direct = exactKeys(value, ['data', 'mime'], ['name']);
    if (!(direct.data instanceof Uint8Array))
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'screenshot data must be Uint8Array bytes');
    const mime = screenshotMime(direct.mime);
    const name = optionalString(direct.name, 'name', 4096);
    return { data: direct.data, mime, ...(name === undefined ? {} : { name: sanitizeAssetName(name, mime) }) };
}
export function validateAsset(value) {
    const asset = exactKeys(value, ['assetId', 'name', 'mime', 'bytes', 'sha256', 'createdAt', 'expiresAt'], ['origin']);
    const bytes = integerValue(asset.bytes, 'asset.bytes', 1, MAX_ASSET_BYTES);
    const sha256 = stringValue(asset.sha256, 'asset.sha256', 64);
    if (!/^[a-f0-9]{64}$/u.test(sha256))
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'asset.sha256 must be lowercase hex');
    const createdAt = integerValue(asset.createdAt, 'asset.createdAt');
    const expiresAt = integerValue(asset.expiresAt, 'asset.expiresAt');
    if (expiresAt <= createdAt)
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'asset expiresAt must be after createdAt');
    const origin = optionalString(asset.origin, 'asset.origin', 2048);
    return {
        assetId: stringValue(asset.assetId, 'asset.assetId', 1024),
        name: stringValue(asset.name, 'asset.name', 4096),
        mime: screenshotMime(asset.mime),
        bytes,
        sha256,
        createdAt,
        expiresAt,
        ...(origin === undefined ? {} : { origin }),
    };
}
function validateNode(value, index) {
    const node = exactKeys(value, ['nodeId', 'credential'], ['role', 'name', 'value', 'bounds', 'blocked']);
    const credential = booleanValue(node.credential, `nodes[${index}].credential`);
    const blocked = node.blocked === undefined ? false : booleanValue(node.blocked, `nodes[${index}].blocked`);
    const role = optionalString(node.role, `nodes[${index}].role`, 256);
    const name = optionalString(node.name, `nodes[${index}].name`, 160);
    const nodeValue = optionalString(node.value, `nodes[${index}].value`, 160);
    let bounds;
    if (node.bounds !== undefined) {
        const box = exactKeys(node.bounds, ['x', 'y', 'width', 'height']);
        bounds = {
            x: finiteNumber(box.x, `nodes[${index}].bounds.x`),
            y: finiteNumber(box.y, `nodes[${index}].bounds.y`),
            width: finiteNumber(box.width, `nodes[${index}].bounds.width`),
            height: finiteNumber(box.height, `nodes[${index}].bounds.height`),
        };
        if (bounds.width < 0 || bounds.height < 0)
            throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, 'snapshot node bounds must be non-negative');
    }
    if (credential) {
        return {
            nodeId: stringValue(node.nodeId, `nodes[${index}].nodeId`, 1024),
            ...(role === undefined ? {} : { role }),
            name: '[credential field]',
            ...(bounds === undefined ? {} : { bounds }),
            credential: true,
            ...(blocked ? { blocked: true } : {}),
        };
    }
    return {
        nodeId: stringValue(node.nodeId, `nodes[${index}].nodeId`, 1024),
        ...(role === undefined ? {} : { role }),
        ...(name === undefined ? {} : { name }),
        ...(nodeValue === undefined ? {} : { value: nodeValue }),
        ...(bounds === undefined ? {} : { bounds }),
        credential: false,
        ...(blocked ? { blocked: true } : {}),
    };
}
function finiteNumber(value, field) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.INVALID, `${field} must be a finite number`);
    }
    return value;
}
function screenshotMime(value) {
    if (value !== 'image/png' && value !== 'image/jpeg' && value !== 'image/webp') {
        throw new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.DENIED, 'Only PNG, JPEG, and WebP screenshots are accepted');
    }
    return value;
}
//# sourceMappingURL=validation.js.map