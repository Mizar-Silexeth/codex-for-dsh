import type { Context } from '@deepseek-ai/cordis';
import { Config as ConfigSchema, type Config as ConfigInput } from './config.js';
export declare const name = "dsh-agent-browser-tools";
export declare const inject: string[];
export declare const Config: import("@deepseek-ai/schemastery").default<ConfigSchema, import("./config.js").ResolvedConfig>;
export type { AgentBrowserActionResult, AgentBrowserAssetRef, AgentBrowserClickInput, AgentBrowserNode, AgentBrowserOpenInput, AgentBrowserPressInput, AgentBrowserScreenshot, AgentBrowserScreenshotInput, AgentBrowserScrollInput, AgentBrowserService, AgentBrowserSnapshot, AgentBrowserStatus, AgentBrowserTakeoverInput, AgentBrowserTakeoverReason, AgentBrowserTakeoverResult, AgentBrowserTypeInput, NavigationApproval, } from './host-contract.js';
/** Mount the independent agent_browser_* tool namespace without touching browserUse. */
export declare function apply(ctx: Context, input: ConfigInput): void;
//# sourceMappingURL=index.d.ts.map