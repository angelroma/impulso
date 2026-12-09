// The MCP server: ten Finance tools, each forwarded to the signed-in user's Ledger.
import { McpServer } from '@modelcontextprotocol/server';
import { getMcpAuthContext } from 'agents/mcp/server';
import { FINANCE_TOOLS, type FinanceToolName } from './contracts.ts';
import type { ToolOutcome } from './ledger.ts';

export interface AuthProps extends Record<string, unknown> {
  /** Stable id of the signed-in person; it names their Ledger. */
  userId: string;
  email: string | null;
}

export type RunTool = (
  userId: string,
  name: FinanceToolName,
  input: unknown,
) => Promise<ToolOutcome>;

export const INSTRUCTIONS = [
  'Call get_context before the first action and reuse its ids; call it again after changing workspace.',
  'If setup_required is true, ask only for a workspace name (suggest Personal) and its currency, ' +
    'use the time zone the client already knows, then call manage_workspace create.',
  "Be brief: reply in the user's language in one or two lines. Do not show reviews or ask for " +
    'confirmation when the request is clear; act and report the result in one line (amount, payee, ' +
    'category, account, new balance).',
  'When a reply has notices or suggested_category, tell the user in one line.',
  'Never ask the user in plain text. Every question (missing or ambiguous account, category, ' +
    "workspace, currency, a suggested_category to accept) goes in the client's choice prompt with " +
    'the matching options from get_context; use a numbered list only if the client has no such ' +
    'prompt. Never explain internals.',
  'Amounts are decimal strings. Use the workspace currency; never convert or guess another one.',
  'Use a new UUID request_id for each new transaction and reuse it only to retry that same one.',
  "Pass the payee name as the user said it. Omit category_id to use the payee's default category. " +
    "When a new payee gets a category, save it as that payee's default with manage_payee update.",
  'For a period report call get_summary with statement: true and always reply with the same ' +
    'table per currency: Date | Concept | Category | Account | Income | Expense | Balance. First ' +
    'row: balance carried over as of opening_date. Then each transaction in the order returned: ' +
    'Concept is the payee or the notes (transfers: account → to_account); a positive change goes ' +
    'under Income, a negative one under Expense, zero under neither. Last row: closing balance ' +
    'with the income and expense totals. Copy amounts as returned; never recompute them.',
  'Never send tokens, passwords or SQL as tool input.',
].join('\n');

function toolResult(outcome: ToolOutcome) {
  if (!outcome.ok) {
    const { code, message } = outcome.error;
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify({ error: { code, message } }),
        },
      ],
      isError: true,
    };
  }
  return {
    content: [{ type: 'text' as const, text: outcome.result }],
    structuredContent: JSON.parse(outcome.result) as Record<string, unknown>,
  };
}

export interface ToolLogEntry {
  event: 'tool_call';
  tool: string;
  /** The `action` of a manage_* or update_transaction call, when it looks like one. */
  action?: string;
  ok: boolean;
  /** Error code and status of a failed call. */
  code?: string;
  status?: number;
  ms: number;
}

/**
 * What one tool call leaves in the logs: which tool, whether it worked and how long it took.
 * Inputs and results are personal financial data and are never logged; neither is who called.
 */
export function toolLogEntry(
  tool: string,
  input: unknown,
  outcome: ToolOutcome,
  ms: number,
): ToolLogEntry {
  const action = (input as { action?: unknown } | null)?.action;
  return {
    event: 'tool_call',
    tool,
    // Only a short lowercase word, so free text can never reach the logs through this field.
    ...(typeof action === 'string' && /^[a-z_]{1,20}$/.test(action)
      ? { action }
      : {}),
    ok: outcome.ok,
    ...(outcome.ok
      ? {}
      : { code: outcome.error.code, status: outcome.error.status }),
    ms,
  };
}

function logToolCall(entry: ToolLogEntry): void {
  // A failure of the server itself is an error; one the caller caused is ordinary.
  if (!entry.ok && (entry.status ?? 500) >= 500) console.error(entry);
  else console.log(entry);
}

/** Builds the server for one request, bound to whoever that request is signed in as. */
export function createFinanceServer(runTool: RunTool): McpServer {
  const props = getMcpAuthContext()?.props as AuthProps | undefined;
  const server = new McpServer(
    { name: 'Impulso', version: '0.3.0' },
    { instructions: INSTRUCTIONS },
  );
  for (const name of Object.keys(FINANCE_TOOLS) as FinanceToolName[]) {
    const tool = FINANCE_TOOLS[name];
    server.registerTool(
      name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input,
        annotations: {
          readOnlyHint: tool.readOnly,
          destructiveHint:
            name === 'update_transaction' || name.startsWith('manage_'),
          idempotentHint: tool.readOnly || name === 'record_transaction',
          openWorldHint: false,
        },
      },
      async (input: unknown) => {
        const started = Date.now();
        let outcome: ToolOutcome;
        if (!props?.userId) {
          outcome = {
            ok: false,
            error: {
              status: 401,
              code: 'invalid_session',
              message: 'Sign in to use Impulso.',
            },
          };
        } else {
          try {
            outcome = await runTool(props.userId, name, input);
          } catch {
            // The Ledger could not be reached or failed outside a tool; the call is still logged.
            outcome = {
              ok: false,
              error: {
                status: 503,
                code: 'unavailable',
                message: 'Impulso is temporarily unavailable. Try again.',
              },
            };
          }
        }
        logToolCall(toolLogEntry(name, input, outcome, Date.now() - started));
        return toolResult(outcome);
      },
    );
  }
  return server;
}
