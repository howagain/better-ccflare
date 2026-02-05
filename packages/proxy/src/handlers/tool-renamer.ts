/**
 * Tool name renamer and Claude Code system prompt injector for Claude Max OAuth compatibility
 *
 * Anthropic's OAuth API requires:
 * 1. System prompt must start with "You are Claude Code, Anthropic's official CLI for Claude."
 * 2. Tool names 'read', 'write', 'edit' must be renamed to PascalCase (Read, Write, Edit)
 *
 * This handler ensures both requirements are met.
 */

import { Logger } from "@better-ccflare/logger";

const log = new Logger("ToolRenamer");

/**
 * Required system prompt for Claude Max OAuth
 */
const CLAUDE_CODE_SYSTEM_PROMPT = "You are Claude Code, Anthropic's official CLI for Claude.";

/**
 * Tool names that conflict with Claude Code's built-in tools.
 * These lowercase names are rejected by Anthropic's OAuth API.
 */
const CONFLICTING_TOOLS: Record<string, string> = {
	read: "Read",
	write: "Write",
	edit: "Edit",
};

// Reverse mapping for response processing
const REVERSE_TOOLS: Record<string, string> = Object.fromEntries(
	Object.entries(CONFLICTING_TOOLS).map(([k, v]) => [v, k]),
);

export interface ToolRenameResult {
	modifiedBody: ArrayBuffer | null;
	hasRenames: boolean;
}

/**
 * Renames conflicting tool names in the request body.
 * This is necessary for Claude Max OAuth tokens which reject requests
 * with tool names that conflict with Claude Code's built-in tools.
 *
 * @param requestBodyBuffer - The buffered request body
 * @returns Modified request body and flag indicating if renames occurred
 */
export function renameToolsInRequest(
	requestBodyBuffer: ArrayBuffer | null,
): ToolRenameResult {
	if (!requestBodyBuffer) {
		return { modifiedBody: null, hasRenames: false };
	}

	try {
		const bodyText = new TextDecoder().decode(requestBodyBuffer);
		const requestBody = JSON.parse(bodyText);

		// Check if there are tools to rename
		if (!requestBody.tools || !Array.isArray(requestBody.tools)) {
			return { modifiedBody: requestBodyBuffer, hasRenames: false };
		}

		let hasRenames = false;

		// Rename tool definitions
		const renamedTools = requestBody.tools.map(
			(tool: { name: string; [key: string]: unknown }) => {
				if (CONFLICTING_TOOLS[tool.name]) {
					hasRenames = true;
					log.debug(`Renaming tool: ${tool.name} -> ${CONFLICTING_TOOLS[tool.name]}`);
					return { ...tool, name: CONFLICTING_TOOLS[tool.name] };
				}
				return tool;
			},
		);

		if (!hasRenames) {
			return { modifiedBody: requestBodyBuffer, hasRenames: false };
		}

		// Also rename tool_choice if it references a conflicting tool
		let toolChoice = requestBody.tool_choice;
		if (
			toolChoice?.type === "tool" &&
			toolChoice.name &&
			CONFLICTING_TOOLS[toolChoice.name]
		) {
			toolChoice = { ...toolChoice, name: CONFLICTING_TOOLS[toolChoice.name] };
		}

		// Rename tool references in message history (tool_use blocks)
		const renamedMessages = requestBody.messages?.map(
			(msg: { role: string; content: unknown }) => {
				if (typeof msg.content === "string" || !Array.isArray(msg.content)) {
					return msg;
				}

				const renamedContent = msg.content.map(
					(block: { type: string; name?: string; [key: string]: unknown }) => {
						if (
							block.type === "tool_use" &&
							typeof block.name === "string" &&
							CONFLICTING_TOOLS[block.name]
						) {
							return { ...block, name: CONFLICTING_TOOLS[block.name] };
						}
						return block;
					},
				);

				return { ...msg, content: renamedContent };
			},
		);

		// Build modified request
		const modifiedRequest = {
			...requestBody,
			tools: renamedTools,
			...(renamedMessages ? { messages: renamedMessages } : {}),
			...(toolChoice ? { tool_choice: toolChoice } : {}),
		};

		log.info(`Renamed ${renamedTools.filter((t: { name: string }) => Object.values(CONFLICTING_TOOLS).includes(t.name)).length} conflicting tool names`);

		const modifiedBody = new TextEncoder().encode(
			JSON.stringify(modifiedRequest),
		);

		return {
			modifiedBody: modifiedBody.buffer as ArrayBuffer,
			hasRenames: true,
		};
	} catch (error) {
		log.error("Failed to rename tools in request", error);
		return { modifiedBody: requestBodyBuffer, hasRenames: false };
	}
}

/**
 * Restores original tool names in response text.
 * Used for both streaming and non-streaming responses.
 *
 * @param responseText - The response text (JSON or SSE)
 * @returns Response text with original tool names restored
 */
export function restoreToolNamesInResponse(responseText: string): string {
	let result = responseText;
	for (const [renamed, original] of Object.entries(REVERSE_TOOLS)) {
		// Replace in JSON "name": "Read" patterns
		result = result.replaceAll(`"name":"${renamed}"`, `"name":"${original}"`);
		result = result.replaceAll(`"name": "${renamed}"`, `"name": "${original}"`);
	}
	return result;
}

/**
 * Check if tool renaming is needed for the given request body.
 * Quick check without full parsing.
 */
export function needsToolRenaming(requestBodyBuffer: ArrayBuffer | null): boolean {
	if (!requestBodyBuffer) return false;
	
	try {
		const bodyText = new TextDecoder().decode(requestBodyBuffer);
		// Quick string check before full parsing
		if (!bodyText.includes('"tools"')) return false;
		
		const requestBody = JSON.parse(bodyText);
		if (!requestBody.tools || !Array.isArray(requestBody.tools)) return false;
		
		return requestBody.tools.some(
			(tool: { name: string }) => CONFLICTING_TOOLS[tool.name],
		);
	} catch {
		return false;
	}
}

export interface ClaudeCodeResult {
	modifiedBody: ArrayBuffer | null;
	wasModified: boolean;
}

/**
 * Ensures the Claude Code system prompt is present for OAuth compatibility.
 * If the first system message doesn't exactly match the required prompt,
 * prepends it to the system array.
 *
 * @param requestBodyBuffer - The buffered request body
 * @returns Modified request body with system prompt ensured
 */
export function ensureClaudeCodeSystemPrompt(
	requestBodyBuffer: ArrayBuffer | null,
): ClaudeCodeResult {
	if (!requestBodyBuffer) {
		return { modifiedBody: null, wasModified: false };
	}

	try {
		const bodyText = new TextDecoder().decode(requestBodyBuffer);
		const requestBody = JSON.parse(bodyText);

		// Check if system prompt already starts with required text
		const system = requestBody.system;
		
		// Normalize system to array format
		let systemArray: Array<{ type: string; text: string; [key: string]: unknown }>;
		if (!system) {
			systemArray = [];
		} else if (typeof system === "string") {
			systemArray = [{ type: "text", text: system }];
		} else if (Array.isArray(system)) {
			systemArray = system;
		} else {
			return { modifiedBody: requestBodyBuffer, wasModified: false };
		}

		// Check if first message is the required prompt
		if (
			systemArray.length > 0 &&
			systemArray[0].type === "text" &&
			systemArray[0].text === CLAUDE_CODE_SYSTEM_PROMPT
		) {
			// Already has correct prompt
			return { modifiedBody: requestBodyBuffer, wasModified: false };
		}

		// Prepend the required prompt
		const newSystemArray = [
			{ type: "text", text: CLAUDE_CODE_SYSTEM_PROMPT },
			...systemArray,
		];

		const modifiedRequest = {
			...requestBody,
			system: newSystemArray,
		};

		log.info("Injected Claude Code system prompt for OAuth compatibility");

		const modifiedBody = new TextEncoder().encode(
			JSON.stringify(modifiedRequest),
		);

		return {
			modifiedBody: modifiedBody.buffer as ArrayBuffer,
			wasModified: true,
		};
	} catch (error) {
		log.error("Failed to inject Claude Code system prompt", error);
		return { modifiedBody: requestBodyBuffer, wasModified: false };
	}
}
