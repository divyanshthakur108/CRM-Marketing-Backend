/** Meta refused (or could not answer) a read-only Page lookup. Carries Meta's own error code so it can be shown, never hidden. */
export class MetaGraphReadError extends Error {
  constructor(
    message: string,
    public readonly metaCode?: number,
    public readonly metaSubcode?: number
  ) {
    super(message);
    this.name = 'MetaGraphReadError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
