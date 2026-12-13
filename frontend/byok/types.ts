import type { ComponentType, ReactNode } from 'react'
import type { LanguageModel, ToolSet } from 'ai'
import type { TextMessagePartComponent, ToolCallMessagePartComponent } from '@assistant-ui/react'
import type { AnswerComponent } from './answer-components'
import type { PageReaders } from './page-context'
import type { ConversationStore } from './storage'
import type { AskAIText } from './text'
import type { AnswerTrace } from './trace'

export type ProviderValues = Record<string, string>
export interface ProviderFormProps {
  values: ProviderValues
  onChange: (values: ProviderValues) => void
}
export interface ProviderPreset {
  id: string
  name: string
  description: string
  defaultValues: ProviderValues
  fields?: { name: string; label: string; type?: 'text' | 'password' | 'url'; placeholder?: string; required?: boolean }[]
  Form?: ComponentType<ProviderFormProps>
  validate?: (values: ProviderValues) => string | undefined
  createModel: (values: ProviderValues) => LanguageModel
  /** Whether the model takes images in the user's messages (the `images` option). Default false. */
  acceptsImages?: boolean
}
export interface McpServerConfig {
  /** Unique identifier; used to namespace tool names. */
  id: string
  name: string
  url: string
  /**
   * Sent with each MCP request: a record, or a function called at the start of each answer with
   * the connected provider's values (the user's key, say, for an LLM gateway that also serves MCP
   * tools to whoever holds a key).
   */
  headers?: Record<string, string> | ((values: ProviderValues) => Record<string, string> | Promise<Record<string, string>>)
  /**
   * Whether its tools are named `id__toolName` (the default), so servers can't collide; false
   * keeps the names the server gives, for one whose names are unique already. An LLM gateway's own
   * MCP endpoint is one: the gateway may add the same tools to the model's requests itself, and
   * declared under its own names they aren't added twice (a gateway skips tools already in the request).
   * A name another server or a page tool has fails the answer, as any duplicate does.
   */
  prefixTools?: boolean
  /**
   * Whether an answer goes on without its tools when the server can't be reached or listed
   * (it is left out of that answer), rather than failing. Default false.
   */
  optional?: boolean
}
export interface AskAIOptions {
  providers?: ProviderPreset[]
  mcpServers?: McpServerConfig[]
  /**
   * Tools that run in the page, beside the MCP servers' (AI SDK `tool()` definitions).
   * Names are used as given and may not contain "__". Pass new definitions as the page's state
   * changes: every call runs the latest one. Adding or removing a name restarts the runtime.
   */
  clientTools?: ToolSet
  /**
   * Gives the assistant a workspace: files kept with each conversation in the browser's private
   * file system (OPFS), and JavaScript it can run over them in a sandbox (QuickJS in a worker, with
   * no network or page access) for calculation and analysis. The tools are named `workspace__…`, so
   * no MCP server may use the id "workspace". Deleting a conversation deletes its files. Default false.
   * Browsers offer OPFS only in secure contexts (HTTPS, or localhost): elsewhere this has no effect
   * (`browserFilesAvailable()` says which, for a prompt that mentions the tools).
   */
  workspace?: boolean
  /**
   * Lets the user attach images to a message (button, paste or drop) when the connected provider
   * `acceptsImages`. Images are scaled to what models read and kept with the conversation in the
   * browser's private file system (OPFS), not in localStorage; each later turn sends them again.
   * Deleting a conversation deletes them. Default false. Like `workspace`, only in secure contexts.
   */
  images?: boolean
  /**
   * Page context: lets the user add elements of the page to a message ("Add from page"), and the
   * model read their data with the `page__read_element` tool. Only elements the host describes
   * with a `data-ai-context` attribute can be added. An element's data is in `data-ai-context-data`
   * (text) or `data-ai-context-source` (JSON: calls of MCP tools and of `pageReaders`;
   * pageContextAttributes builds it) (page-source.ts). The tools are named `page__…`, so no MCP
   * server may use the id "page". Default false.
   */
  pageContext?: boolean
  /**
   * Functions a page element's data-ai-context-source can call by name (`{ "reader": name, "args": … }`),
   * for what no MCP tool computes: data the page holds. Pass new ones as the page changes: each read
   * uses the latest.
   */
  pageReaders?: PageReaders
  /**
   * Components the model may place in its answers, such as charts: it writes a
   * ```component:<name>``` fence with JSON props, and the default Markdown renders the host's
   * component there (answer-components.ts). The model is told about them unless
   * `componentInstructions` is false.
   */
  answerComponents?: readonly AnswerComponent[]
  /** Adds the answer components' instructions to the system prompt. Default true. */
  componentInstructions?: boolean
  systemPrompt?: string
  /** Where conversations and the open one are saved in localStorage (ignored for conversations when `conversationStore` is set). Default `byok-ai:conversations`. */
  storageKey?: string
  /**
   * Custom backing store for conversations (e.g. a server API), replacing browser `localStorage`
   * for conversation history while keeping the provider connection under `connectionKey`.
   */
  conversationStore?: ConversationStore
  /**
   * Where the provider connection is saved: `${storageKey}:connection` when omitted, and never
   * `storageKey` itself. Assistants with the same key share one connection: connecting or
   * disconnecting in one updates the others, in this tab and in other tabs. Each keeps its own
   * conversations under its `storageKey` (or `conversationStore`).
   */
  connectionKey?: string
  /** The assistant's name: the panel's label, and the trigger's. Default "Ask AI". */
  title?: string
  /**
   * The words of the built-in parts, key by key over the English defaults (`defaultText`), such as
   * in the interface's language. Pass new text when the language changes: every part follows.
   */
  text?: Partial<AskAIText>
  /** Model steps per answer, each a model call that may call tools. Default 8. */
  maxSteps?: number
  /** Output token limit per model step; the provider's default when omitted. */
  maxOutputTokens?: number
  /** Tool calls allowed per answer; after that the model answers without tools. Unlimited when omitted. */
  maxToolCalls?: number
  /**
   * Called once each answer has ended, however it ended (answered, stopped short, failed or
   * cancelled), with what it did: what the model was given, each model call with its text, tool
   * calls and token usage, and when (AnswerTrace), for logging, analytics or tracing. It holds what
   * the conversation holds, tool inputs and outputs included; never the provider's key or MCP
   * headers, and images and files only by their media type. It runs after the answer, apart from
   * it: a callback that throws or rejects doesn't affect the assistant. Pass a new one at any time:
   * each answer calls the latest.
   */
  onAnswer?: (trace: AnswerTrace) => void
}

export interface AskAIProviderProps extends AskAIOptions { children: ReactNode }
export interface AskAIChatProps {
  /** Override message text and tool rendering while retaining chat behavior. */
  components?: {
    Text?: TextMessagePartComponent
    ToolFallback?: ToolCallMessagePartComponent
    /** Layout slots run inside the existing assistant-ui runtime and message scopes. */
    UserMessage?: ComponentType
    AssistantMessage?: ComponentType
    /** Replaces a user message while it is being edited (default AskAIEditComposer). */
    EditComposer?: ComponentType
    Empty?: ComponentType
    Composer?: ComponentType
  }
}
export interface AskAIProps extends AskAIOptions, AskAIChatProps { children?: ReactNode }
