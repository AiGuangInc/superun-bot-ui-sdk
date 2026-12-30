export interface BotSubagentInfo {
  thread_id: string;
  agent_name?: string;
  status: string;
}

export type BotActivityState = 'session' | 'subagent' | 'idle';

/** Native runtime events are intentionally open: new server events remain observable. */
export interface BotEvent {
  id?: string;
  type: string;
  processed_at?: string | null;
  session_thread_id?: string | null;
  parent_thread_id?: string | null;
  agent_name?: string | null;
  status?: string;
  active_count?: number;
  subagents?: BotSubagentInfo[];
  message_id?: string;
  preview_id?: string;
  delta?: unknown;
  reply_to_message_id?: string | null;
  group_id?: string;
  bot_id?: string;
  conversation_id?: string;
  sender_bot_id?: string | null;
  to_bot_id?: string | null;
  content?: BotContent[];
  name?: string;
  input?: unknown;
  output?: unknown;
  tool_use_id?: string;
  custom_tool_use_id?: string;
  mcp_tool_use_id?: string;
  is_error?: boolean;
  stop_reason?: { type?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface BotContent {
  type?: string;
  text?: string;
  title?: string;
  source?: { type?: string; media_type?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export interface BotConversation {
  id: string;
  title?: string | null;
  status?: string;
  is_default?: boolean;
  workbench?: boolean;
  task_mode?: boolean;
  taskMode?: boolean;
  subagent_status?: string;
  subagents?: BotSubagentInfo[];
  [key: string]: unknown;
}

export interface BotArchivedConversation {
  id: string;
  object: 'bot.conversation.archived';
  archived: boolean;
}

export interface BotArchivedGroupConversations {
  groupId: string;
  object: 'bot.group.conversations.archived';
  archived: boolean;
  archivedConversationIds: string[];
  alreadyArchivedConversationIds: string[];
}

export interface BotPage<T> {
  data: T[];
  next_page?: string | null;
}

/** Preserve an uploaded native file ID; other sources depend on the target environment. */
export type BotAttachment =
  | { file_id: string; name?: never; mediaType?: never; url?: never; data?: never }
  | ({ name: string; mediaType: string; file_id?: never } & (
      | { url: string; data?: never }
      | { data: string; url?: never }
    ));

export type BotSuggestionAction = 'send' | 'prefill' | 'upload';

export interface BotSuggestion {
  readonly label: string;
  readonly action: BotSuggestionAction;
  readonly text: string;
}

export interface BotQuestionItem {
  question: string;
  options: string[];
  multiSelect: boolean;
  allowOther: boolean;
}

export interface BotQuestionAnswerOptions {
  answers?: readonly (readonly string[])[];
  skipped?: boolean;
}

export interface BotMessageInput {
  text: string;
  attachments?: readonly BotAttachment[];
  question_id?: string;
  question_answers?: readonly (readonly string[])[];
  question_skipped?: boolean;
  reply_to_message_id?: string;
}

export interface RequestOptions { signal?: AbortSignal }
export interface BotIdentityAccess {
  botIds: readonly string[];
  groupIds: readonly string[];
}
export type IssueIdentityKeyOptions = RequestOptions & Partial<BotIdentityAccess>;
export interface ConversationRequestOptions extends RequestOptions { groupId?: string }
export interface PageOptions extends ConversationRequestOptions { page?: string }
export interface EventPageOptions extends PageOptions {
  order?: 'asc' | 'desc';
  limit?: number;
  /** Resume ascending pagination after a durable event ID. Omit when using page. */
  after?: string;
}
export interface StreamOptions extends ConversationRequestOptions { lastEventId?: string }

export interface BotGroupMessageInput extends BotMessageInput { to_bot_id?: string }
export interface BotGroupSendOptions extends RequestOptions { idempotencyKey?: string }
export interface BotGroupDelivery extends BotPage<BotEvent> {
  message_id: string;
  conversation_id: string;
  delivery_status: 'accepted';
}

export interface BotAvatarConfig {
  /** Host-provided image. Use a relative path or an HTTP(S) URL. */
  url?: string;
  /** Legacy appearance metadata is preserved for consumers that read native profiles. */
  schemaVersion?: number;
  designVersion?: string;
  shape?: string;
  color?: string;
  eyes?: { style?: string };
}

export interface BotProfile {
  botId: string;
  name?: string | null;
  avatar?: BotAvatarConfig | null;
  config?: { avatar?: BotAvatarConfig | null; taskMode?: boolean } | null;
}

export interface BotIdentitySelection {
  externalId: string;
  applicationId?: string | null;
}

export interface BotIdentity {
  identityId: string;
  ownerId: string;
  externalId: string;
  applicationId: string;
  identityType: 'NORMAL' | 'ADMIN' | 'PUBLIC';
}

export interface BotIdentityKey {
  keyId: string;
  key: string;
  identityId: string;
  /** Expiration as Unix milliseconds. */
  expiresAt: number;
}

export type BotAssetType = 'FILE' | 'MEMORY_STORE' | 'CLOUD_COMPUTER';
export interface BotAsset {
  resourceType: BotAssetType;
  resourceId: string;
}

export interface BotFile {
  id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
}

export type BotFileDisposition = 'attachment' | 'inline';
export type BotFileVariant = 'original' | 'thumbnail';

export interface BotFileDownloadUrl {
  url: string;
  expires_at: string;
  filename: string;
  mime_type: string;
  source_mime_type?: string;
  size_bytes: number;
}

export interface BotFileDownloadUrlOptions extends RequestOptions {
  disposition?: BotFileDisposition;
  variant?: BotFileVariant;
}

export interface BotFileUploadInput {
  file: Blob;
  filename?: string;
}

export interface BotFileUploadOptions extends RequestOptions {
  botId?: string;
  groupId?: string;
}

export interface BotMemoryStore {
  id: string;
  name: string;
}

export interface BotMemory {
  id: string;
  content: string;
  content_sha256: string;
  path?: string;
}

export type BotDesktopState = 'bot' | 'pending' | 'human' | 'returning';

export interface BotDesktopView {
  /** Signed sandbox page. Opening this URL starts in view-only mode. */
  readonly url: string;
  /** View-only RFB connection for hosts that render their own noVNC client. */
  readonly webSocketUrl: string;
  readonly expiresInSeconds: number;
  requestControl(options?: RequestOptions): Promise<BotDesktopControl>;
  /** Emits the current owner and subsequent changes. Aborting stops only this subscription. */
  watchState(onState: (state: BotDesktopState) => void, options: { signal: AbortSignal }): Promise<void>;
}

export interface BotDesktopControl {
  /** Opens a viewer with a Take control action. Treat both URLs as credentials. */
  readonly url: string;
  /** Opening this one-use RFB connection claims control when the Bot's pending input drains. */
  readonly webSocketUrl: string;
  readonly claimWithinSeconds: number;
  readonly leaseSeconds: number;
  /** Explicitly give back this grant's active or pending control lease. */
  release(options?: RequestOptions): Promise<void>;
}

export interface BotCloudComputer {
  id: string;
  specId: string;
  status: string;
}

export interface BotCloudComputerInput {
  specId?: string;
  timeout?: number;
  checkpointId?: string;
}

export interface BotConnectorAuthorization {
  type: 'bot.connector.oauth/v1';
  key: string;
  authorizationUrl: string;
  attemptToken: string;
  expiresAt: string;
}

export interface BotConnectorStatus {
  status: string;
  key?: string;
  vaultId?: string;
  /** A mounted public app can report connected without an authenticated account. */
  authStatus?: 'valid' | 'invalid' | 'not_logged_in' | 'unknown';
  /** Machine-readable hint such as `verification_code_required` or `login_code_rejected`. */
  reason?: string;
  /** Human-readable server diagnostic, safe to show next to the card. */
  detail?: string;
}

/** Browser OAuth: open `authorizationUrl` in a new window, then check the result. */
export interface BotConnectorOAuthAction {
  type?: 'bot.connector.oauth/v1';
  authorizationUrl: string;
  expiresAt?: string;
}

interface BotConnectorCliActionBase {
  key?: string;
  displayName?: string;
  expiresAt?: string;
}

/** CLI device flow: show `userCode`, open `verificationUri`, then poll until connected. */
export interface BotConnectorDeviceFlowAction extends BotConnectorCliActionBase {
  type: 'bot.connector.device_flow/v1';
  verificationUri: string;
  userCode: string;
  intervalSeconds?: number;
}

/** Platform-managed CLI login. With `codeInput`, the page shows a code the user pastes back. */
export interface BotConnectorManagedLoginAction extends BotConnectorCliActionBase {
  type: 'bot.connector.managed_login/v1';
  verificationUri: string;
  codeInput?: boolean;
  intervalSeconds?: number;
}

export interface BotConnectorSecretField {
  name: string;
  label?: string;
  required?: boolean;
  /** Defaults to true: render as a password input. */
  secret?: boolean;
  helpUrl?: string;
}

/** Secret form. Values go straight to the Vault and never enter the conversation. */
export interface BotConnectorSecretEnvAction extends BotConnectorCliActionBase {
  type: 'bot.connector.secret_env/v1';
  fields: BotConnectorSecretField[];
}

/** Manual login inside the sandbox, saved to the Vault by the agent. */
export interface BotConnectorCliLoginAction extends BotConnectorCliActionBase {
  type: 'bot.connector.cli_login/v1';
  loginHint?: string;
  stateDirs?: string[];
}

export type BotConnectorCliAction =
  | BotConnectorDeviceFlowAction
  | BotConnectorManagedLoginAction
  | BotConnectorSecretEnvAction
  | BotConnectorCliLoginAction;

/** The current interaction behind a pending connector card. */
export type BotConnectorCardAction = BotConnectorOAuthAction | BotConnectorCliAction;

export interface BotConnectorFinishOptions extends ConversationRequestOptions {
  /** Code shown by a managed login page (`managed_login/v1` with `codeInput`). */
  verificationCode?: string;
}

export interface BotConversationCreateOptions extends ConversationRequestOptions {
  /** Omit to use defaults. An empty list disables this type for the new conversation. */
  fileIds?: readonly string[];
  memoryStoreIds?: readonly string[];
  isDefault?: boolean;
}
export type BotEventListener = (event: BotEvent, sseId?: string) => void;

export interface BotEventConnection {
  consume(onEvent: BotEventListener): Promise<void>;
  close(): void | Promise<void>;
}

export interface BotConnectorCard {
  /** Supplied by the live stream, never by history or cached actions. */
  liveTarget?: { botId: string; conversationId: string; groupId?: string; feed?: 'raw' | 'bot' };
  id: string;
  key: string;
  status: string;
  actionId?: string;
  expiresAt?: string;
}

export interface BotTransport {
  ensureSuperunAuthorization?(options: import('./superun-auth.js').SuperunAuthorizationOptions):
    Promise<import('./superun-auth.js').SuperunAuthorizationResult>;
  openDesktop?(botId: string, conversationId: string, options?: ConversationRequestOptions): Promise<BotDesktopView>;
  getFileDownloadUrl?(fileId: string, options?: BotFileDownloadUrlOptions): Promise<BotFileDownloadUrl>;
  fetchSignedFile?(url: string, options?: RequestOptions): Promise<Blob>;
  downloadConversationFile?(botId: string, conversationId: string, fileId: string, options?: ConversationRequestOptions): Promise<Blob>;
  getConnectorCardAction?(botId: string, conversationId: string, cardId: string, actionId: string, options?: ConversationRequestOptions): Promise<BotConnectorCardAction>;
  finishConnectorCardAction?(botId: string, conversationId: string, cardId: string, actionId: string, cancel?: boolean, options?: BotConnectorFinishOptions): Promise<BotConnectorStatus>;
  submitConnectorCardSecrets?(botId: string, conversationId: string, cardId: string, actionId: string, secrets: Readonly<Record<string, string>>, options?: ConversationRequestOptions): Promise<BotConnectorStatus>;
  prepare(botId: string, options?: RequestOptions): Promise<Record<string, unknown>>;
  listConversations(botId: string, options?: PageOptions): Promise<BotPage<BotConversation>>;
  createConversation(botId: string, options?: BotConversationCreateOptions): Promise<BotConversation>;
  getConversation(botId: string, conversationId: string, options?: ConversationRequestOptions): Promise<BotConversation>;
  archiveConversation?(botId: string, conversationId: string, options?: ConversationRequestOptions): Promise<BotArchivedConversation>;
  listEvents(botId: string, conversationId: string, options?: EventPageOptions): Promise<BotPage<BotEvent>>;
  sendMessage(botId: string, conversationId: string, message: BotMessageInput, options?: ConversationRequestOptions): Promise<BotPage<BotEvent>>;
  interrupt(botId: string, conversationId: string, options?: ConversationRequestOptions): Promise<BotPage<BotEvent>>;
  listBotEvents(botId: string, conversationId: string, options?: EventPageOptions): Promise<BotPage<BotEvent>>;
  openBotStream(botId: string, conversationId: string, options?: StreamOptions): Promise<BotEventConnection>;
  openEventStream(botId: string, conversationId: string, options?: StreamOptions): Promise<BotEventConnection>;
  listGroupEvents?(groupId: string, options?: EventPageOptions): Promise<BotPage<BotEvent>>;
  openGroupStream?(groupId: string, options?: StreamOptions): Promise<BotEventConnection>;
  sendGroupMessage?(groupId: string, message: BotGroupMessageInput, options?: BotGroupSendOptions): Promise<BotGroupDelivery>;
  archiveGroupDefaultConversations?(groupId: string, options?: RequestOptions): Promise<BotArchivedGroupConversations>;
}

export type BotMessagePart =
  | { type: 'text'; text: string }
  | { type: 'connector'; card: BotConnectorCard }
  | {
      type: 'question';
      questionId: string;
      question: string;
      options: string[];
      multiSelect?: boolean;
      allowOther?: boolean;
      questions?: readonly BotQuestionItem[];
      answered: boolean;
      skipped?: boolean;
    }
  | { type: 'image' | 'document'; name?: string; mediaType?: string; source?: BotContent['source'] }
  | {
      type: 'tool';
      toolCallId: string;
      name: string;
      input: unknown;
      state: 'input-available' | 'output-available' | 'interrupted';
      output?: unknown;
      isError?: boolean;
    };

export interface BotMessage {
  id: string;
  /** Stable React reconciliation key across preview -> durable message handoff. */
  renderKey?: string;
  role: 'user' | 'assistant';
  parts: readonly BotMessagePart[];
  complete: boolean;
  suggestions?: readonly BotSuggestion[];
  threadId?: string;
  author?: string;
  questionId?: string;
  questionAnswers?: readonly (readonly string[])[];
  questionSkipped?: boolean;
  replyToMessageId?: string;
  messageId?: string;
  botId?: string;
  senderBotId?: string;
  toBotId?: string;
  conversationId?: string;
  groupId?: string;
}

export interface BotThread {
  /** The root message ID, or the oldest missing ancestor while history loads. */
  id: string;
  root?: BotMessage;
  replies: readonly BotMessage[];
}

export type BotGroupMemberItem =
  | { type: 'message'; id: string; message: BotMessage }
  | { type: 'peer'; id: string; direction: 'outgoing' | 'incoming'; peerBotId: string; message: BotMessage };

export interface BotMessageAnchor {
  readonly id: string;
  readonly preview: string;
  readonly attachmentName?: string;
  readonly hasAttachment?: boolean;
  readonly botId?: string;
  readonly toBotId?: string;
  readonly replyToMessageId?: string;
  readonly createdAt?: string;
}

export interface BotGroupSessionStatus {
  readonly botId: string;
  readonly status: string;
  readonly stopReason?: BotEvent['stop_reason'];
  readonly conversationId?: string;
  readonly subagentStatus?: string;
  readonly activeSubagentCount?: number;
  readonly subagents?: readonly BotSubagentInfo[];
}
