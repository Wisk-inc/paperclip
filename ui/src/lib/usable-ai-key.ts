import type { AiConnectionBinding, AiManagedConnectionSummary, AiProvider } from "@paperclipai/shared";

/**
 * The key binding an agent can really run with for a provider, or null when there is none.
 *
 * Two connections count, as the server resolves bindings:
 * - the person's own default for the provider ("responsible_user" resolves to exactly that);
 * - a company-shared connection, bound by its ids ("shared").
 *
 * A personal key that is not the person's default, another member's personal key, and any
 * connection that is not connected or not usable for this agent do not count: the model picker
 * used to unlock models for them and then every switch was refused ("Connect an account and
 * choose your personal default").
 *
 * `apiKeyOnly`: only a connection holding an API key, not a subscription sign-in (the Claude
 * models offered under "your Anthropic key" run through the API, which a sign-in cannot do).
 */
export function usableAiKeyBinding(
  connections: readonly AiManagedConnectionSummary[] | undefined,
  currentUserId: string | null | undefined,
  provider: AiProvider,
  options: { apiKeyOnly?: boolean } = {},
): AiConnectionBinding | null {
  const usable = (connections ?? []).filter(
    (connection) =>
      connection.provider === provider &&
      connection.status === "connected" &&
      !connection.unavailableReason &&
      (!options.apiKeyOnly || connection.method === "api_key"),
  );
  const ownDefault = usable.find(
    (connection) =>
      connection.ownership === "personal" &&
      connection.isDefault &&
      (!currentUserId || !connection.ownerUserId || connection.ownerUserId === currentUserId),
  );
  if (ownDefault) return { provider, method: ownDefault.method, mode: "responsible_user" };
  const shared = usable.find((connection) => connection.ownership === "shared");
  if (shared) return { provider, method: shared.method, mode: "shared", connectionId: shared.id, grantId: shared.grantId };
  return null;
}

/** The providers the person has a usable key for (their own default or a company-shared one). */
export function usableAiKeyProviders(
  connections: readonly AiManagedConnectionSummary[] | undefined,
  currentUserId: string | null | undefined,
): Set<AiProvider> {
  const providers = new Set<AiProvider>();
  for (const connection of connections ?? []) {
    if (providers.has(connection.provider)) continue;
    if (usableAiKeyBinding(connections, currentUserId, connection.provider)) providers.add(connection.provider);
  }
  return providers;
}

/**
 * Whether an agent's saved key binding would be accepted for its runs: the person's own default
 * for "responsible_user", or the named connection, connected and usable, for "shared"/"delegated".
 */
export function aiKeyBindingUsable(
  binding: AiConnectionBinding,
  connections: readonly AiManagedConnectionSummary[] | undefined,
  currentUserId: string | null | undefined,
): boolean {
  if (binding.mode === "responsible_user") {
    return usableAiKeyBinding(connections, currentUserId, binding.provider)?.mode === "responsible_user";
  }
  const connection = (connections ?? []).find((item) => item.id === binding.connectionId && item.grantId === binding.grantId);
  return Boolean(
    connection &&
      connection.provider === binding.provider &&
      connection.method === binding.method &&
      connection.status === "connected" &&
      !connection.unavailableReason &&
      connection.ownership === (binding.mode === "shared" ? "shared" : "personal"),
  );
}
