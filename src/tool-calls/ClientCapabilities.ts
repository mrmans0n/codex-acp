import type * as acp from "@agentclientprotocol/sdk/unstable";
import {
    AIR_AGENT_FILE_CHANGE_REPORT_KEY,
    AIR_ASYNC_TASKS_KEY,
    AIR_DIFF_PATCH_KEY,
    AIR_PLAN_CONTENT_DELTA_KEY,
    AIR_RAW_INPUT_RENDERING_KEY,
    AIR_SESSION_FAILURE_KEY,
    clientSupportsAirCapability,
    isAirClient,
} from "../AirExtension";
import {type AgentFileChangeReportFormat, clientRequestsNeutralAgentFileChangeReport} from "../AgentFileChangeReport";
import {clientRequestsNeutralDiffPatch} from "../GitPatch";
import {PROMPT_SUGGESTIONS_META_KEY} from "../PromptSuggestionGenerator";
import {clientRequestsNeutralSessionFailure, type SessionFailureFormat} from "../SessionFailureExtension";
import {
    clientRequestsNeutralPresentation,
    NEUTRAL_PERMISSION_PRESENTATION_META_KEY,
    NEUTRAL_QUESTION_CUSTOM_ANSWER_META_KEY,
    NEUTRAL_RECOMMENDED_CONFIG_VALUE_META_KEY,
    NEUTRAL_COMMAND_PRESENTATION_META_KEY,
    NEUTRAL_REASONING_EFFORTS_META_KEY,
} from "../permissions/metadata";

/** The ACP v1 metadata key for a command output chunk. */
type TerminalOutputKey = "terminal_output" | "terminal_output_delta";

/**
 * How a file change diff carries a Git patch: not at all, in the AIR `diffPatch` extension,
 * in the client-neutral top-level `_meta.diffPatch`, or as the patch of an ACP v2 diff.
 */
export type DiffPatchFormat = "none" | "air" | "neutral" | "acpV2";

/** The AIR capabilities that change the tool call and plan reports. */
export type AirCapabilities = {
    /** AIR renders `rawInput` itself, so the adapter sends no display copy of the input in `content`. */
    readonly rawInputRendering: boolean;
    /** AIR appends `plan_update._meta.jetbrains.air.contentDelta` to the plan content. */
    readonly planContentDelta: boolean;
    /** AIR reads a file change as a Git patch, see `docs/air-extensions.md#diff-patch`. */
    readonly diffPatch: boolean;
};

/** Client preferences for session updates, resolved once during `initialize`. */
export class ClientCapabilities {
    static readonly DEFAULT = ClientCapabilities.from(null);

    /** The client declares `_meta.jetbrains.air`. */
    readonly airClient: boolean;
    /** Only AIR on ACP v1 uses the AIR tool call contract. */
    readonly airToolCallContract: boolean;
    /** The client is AIR or declares `_meta.goal`. */
    readonly goal: boolean;
    /** AIR declares its versioned asyncTasks capability; other clients opt in with literal true. */
    readonly asyncTasks: boolean;
    /** The ACP v1 chunk key, `"acpV2"` for native terminal updates, or `null` to omit terminal output. */
    readonly terminalOutputFormat: TerminalOutputKey | "acpV2" | null;
    /** The client shows `plan_update`. Other clients get the plan as agent message text. */
    readonly planUpdates: boolean;
    readonly tokenUsage: boolean;
    readonly air: AirCapabilities;
    readonly diffPatchFormat: DiffPatchFormat;
    readonly sessionFailureFormat: SessionFailureFormat;
    readonly agentFileChangeReportFormat: AgentFileChangeReportFormat;
    /** A permission request has its own `title` and `description` (ACP v2). */
    readonly permissionPromptFields: boolean;
    /** The client gets the permission presentation in `_meta.permissionPresentation`. Only ACP v1 reads the opt-in. */
    readonly neutralPermissionPresentation: boolean;
    /** A question's note field carries `_meta.questionCustomAnswer`. Only ACP v1 reads the opt-in. */
    readonly neutralQuestionCustomAnswer: boolean;
    /** Model and effort selectors carry `_meta.recommendedConfigValue`. Only ACP v1 reads the opt-in. */
    readonly neutralRecommendedConfigValue: boolean;
    /** Available commands carry `_meta.commandPresentation`. Only ACP v1 reads the opt-in. */
    readonly neutralCommandPresentation: boolean;
    /** Each `model` option entry carries `_meta.reasoningEfforts`. Only ACP v1 reads the opt-in. */
    readonly neutralReasoningEfforts: boolean;
    /**
     * A prompt that names `_meta.promptSuggestions.id` gets the predicted follow-up prompt of its turn.
     * Only ACP v1 reads the opt-in.
     */
    readonly neutralPromptSuggestions: boolean;

    private constructor(values: Omit<ClientCapabilities, "terminalOutputKey" | "predictsPrompts">) {
        this.airClient = values.airClient;
        this.airToolCallContract = values.airToolCallContract;
        this.goal = values.goal;
        this.asyncTasks = values.asyncTasks;
        this.terminalOutputFormat = values.terminalOutputFormat;
        this.planUpdates = values.planUpdates;
        this.tokenUsage = values.tokenUsage;
        this.air = values.air;
        this.diffPatchFormat = values.diffPatchFormat;
        this.sessionFailureFormat = values.sessionFailureFormat;
        this.agentFileChangeReportFormat = values.agentFileChangeReportFormat;
        this.permissionPromptFields = values.permissionPromptFields;
        this.neutralPermissionPresentation = values.neutralPermissionPresentation;
        this.neutralQuestionCustomAnswer = values.neutralQuestionCustomAnswer;
        this.neutralRecommendedConfigValue = values.neutralRecommendedConfigValue;
        this.neutralCommandPresentation = values.neutralCommandPresentation;
        this.neutralPromptSuggestions = values.neutralPromptSuggestions;
        this.neutralReasoningEfforts = values.neutralReasoningEfforts;
    }

    /** Whether the client reads predicted follow-up prompts, in any form. */
    get predictsPrompts(): boolean {
        return this.airClient || this.neutralPromptSuggestions;
    }

    /**
     * Resolves ACP v1 preferences. `terminal_output_delta` takes precedence over `terminal_output`.
     * With neither flag, AIR receives no terminal output and other clients get `terminal_output_delta`.
     */
    static from(capabilities: acp.ClientCapabilities | null | undefined): ClientCapabilities {
        const airClient = isAirClient(capabilities);
        const diffPatch = clientSupportsAirCapability(capabilities, AIR_DIFF_PATCH_KEY);
        const goal = capabilities?._meta?.["goal"];
        const meta = capabilities?._meta;
        let terminalOutputFormat: TerminalOutputKey | null = airClient ? null : "terminal_output_delta";
        if (meta?.["terminal_output_delta"] === true) terminalOutputFormat = "terminal_output_delta";
        else if (meta?.["terminal_output"] === true) terminalOutputFormat = "terminal_output";
        return new ClientCapabilities({
            airClient,
            airToolCallContract: airClient,
            goal: airClient || (goal !== null && typeof goal === "object" && !Array.isArray(goal)),
            asyncTasks: airClient
                ? clientSupportsAirCapability(capabilities, AIR_ASYNC_TASKS_KEY)
                : capabilities?._meta?.["async-tasks"] === true,
            terminalOutputFormat,
            planUpdates: capabilities?.plan != null,
            tokenUsage: capabilities?.session?.tokenUsage != null,
            air: {
                rawInputRendering: clientSupportsAirCapability(capabilities, AIR_RAW_INPUT_RENDERING_KEY),
                planContentDelta: clientSupportsAirCapability(capabilities, AIR_PLAN_CONTENT_DELTA_KEY),
                diffPatch,
            },
            // A client that declares both forms gets only the client-neutral one.
            diffPatchFormat: clientRequestsNeutralDiffPatch(capabilities) ? "neutral" : diffPatch ? "air" : "none",
            // Likewise, and the client-neutral form selects the whole typed failure lane.
            sessionFailureFormat: clientRequestsNeutralSessionFailure(capabilities)
                ? "neutral"
                : clientSupportsAirCapability(capabilities, AIR_SESSION_FAILURE_KEY) ? "air" : "none",
            // Likewise. The request and the report use the selected form.
            agentFileChangeReportFormat: clientRequestsNeutralAgentFileChangeReport(capabilities)
                ? "neutral"
                : clientSupportsAirCapability(capabilities, AIR_AGENT_FILE_CHANGE_REPORT_KEY) ? "air" : "none",
            permissionPromptFields: false,
            neutralPermissionPresentation: clientRequestsNeutralPresentation(capabilities, NEUTRAL_PERMISSION_PRESENTATION_META_KEY),
            neutralQuestionCustomAnswer: clientRequestsNeutralPresentation(capabilities, NEUTRAL_QUESTION_CUSTOM_ANSWER_META_KEY),
            neutralRecommendedConfigValue: clientRequestsNeutralPresentation(capabilities, NEUTRAL_RECOMMENDED_CONFIG_VALUE_META_KEY),
            neutralCommandPresentation: clientRequestsNeutralPresentation(capabilities, NEUTRAL_COMMAND_PRESENTATION_META_KEY),
            neutralPromptSuggestions: clientRequestsNeutralPresentation(capabilities, PROMPT_SUGGESTIONS_META_KEY),
            neutralReasoningEfforts: clientRequestsNeutralPresentation(capabilities, NEUTRAL_REASONING_EFFORTS_META_KEY),
        });
    }

    /**
     * All ACP v2 clients, including AIR, use native terminal and diff updates.
     * Reads, searches and directory listings have no terminal, so their results go in `content`.
     */
    static fromV2(capabilities: acp.ClientCapabilities | null | undefined): ClientCapabilities {
        return new ClientCapabilities({
            airClient: isAirClient(capabilities),
            airToolCallContract: false,
            goal: isAirClient(capabilities),
            asyncTasks: clientSupportsAirCapability(capabilities, AIR_ASYNC_TASKS_KEY),
            terminalOutputFormat: "acpV2",
            planUpdates: true,
            tokenUsage: true,
            air: {rawInputRendering: false, planContentDelta: false, diffPatch: false},
            diffPatchFormat: "acpV2",
            // ACP v2 has its own terminal failure state, so it ignores the client-neutral opt-in.
            sessionFailureFormat: clientSupportsAirCapability(capabilities, AIR_SESSION_FAILURE_KEY) ? "air" : "none",
            // The client-neutral report is an ACP v1 extension, so v2 ignores its opt-in.
            agentFileChangeReportFormat: clientSupportsAirCapability(capabilities, AIR_AGENT_FILE_CHANGE_REPORT_KEY)
                ? "air"
                : "none",
            permissionPromptFields: true,
            // A v2 request has its own title and description, so v2 ignores both client-neutral opt-ins.
            neutralPermissionPresentation: false,
            neutralQuestionCustomAnswer: false,
            neutralRecommendedConfigValue: false,
            neutralCommandPresentation: false,
            neutralPromptSuggestions: false,
            neutralReasoningEfforts: false,
        });
    }

    /**
     * Returns the metadata key for this command, or `null` if its output cannot stream.
     * Only `terminal_output_delta` supports commands without a terminal. The v2 adapter
     * converts `terminal_output` into native terminal updates before sending them.
     */
    terminalOutputKey(hasTerminal: boolean): TerminalOutputKey | null {
        if (this.terminalOutputFormat === "terminal_output_delta") return "terminal_output_delta";
        return hasTerminal && this.terminalOutputFormat !== null ? "terminal_output" : null;
    }
}
