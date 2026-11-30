/**
 * @file
 *
 * Keeps the bot token out of every log line and error message.
 */

/**
 * Replaces every occurrence of a secret with `<token>`.
 *
 * @param text - The text.
 * @param secret - The secret; an empty one changes nothing.
 * @returns The text without the secret.
 */
export function redact(text: string, secret: string): string {
  return secret === '' ? text : text.split(secret).join('<token>');
}
