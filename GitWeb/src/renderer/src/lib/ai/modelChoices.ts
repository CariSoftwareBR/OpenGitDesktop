/**
 * The models to offer for a provider, as Settings › IA and the chat's model
 * picker both list them: '' first for a harness (its own default model), then
 * the saved model when the loaded list doesn't name it, then the list.
 */
export function modelChoices(models: string[], current: string, harness: boolean): string[] {
  const saved = current && !models.includes(current) ? [current] : []
  return [...(harness ? [''] : []), ...saved, ...models]
}
