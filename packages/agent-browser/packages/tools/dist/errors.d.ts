import { HarnessError } from '@deepseek-ai/dsh-llm';
export declare const AGENT_BROWSER_ERROR_CODES: {
    readonly UNAVAILABLE: "AGENT_BROWSER_UNAVAILABLE";
    readonly INVALID: "AGENT_BROWSER_INVALID";
    readonly STALE: "AGENT_BROWSER_STALE";
    readonly DENIED: "AGENT_BROWSER_DENIED";
    readonly APPROVAL_REQUIRED: "AGENT_BROWSER_APPROVAL_REQUIRED";
    readonly APPROVAL_DENIED: "AGENT_BROWSER_APPROVAL_DENIED";
    readonly ATTACHMENT_FAILED: "AGENT_BROWSER_ATTACHMENT_FAILED";
    readonly HOST_FAILED: "AGENT_BROWSER_HOST_FAILED";
};
export declare class AgentBrowserError extends HarnessError {
    constructor(code: string, message: string, options?: ErrorOptions);
}
export declare function toAgentBrowserError(error: unknown): AgentBrowserError;
//# sourceMappingURL=errors.d.ts.map