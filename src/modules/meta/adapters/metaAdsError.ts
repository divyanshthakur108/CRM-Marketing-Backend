/** An error Meta itself returned for an ads call: carries Meta's own error code so it can be shown, never hidden. */
export class MetaAdsError extends Error {
  constructor(
    message: string,
    public readonly metaCode?: number,
    public readonly metaSubcode?: number
  ) {
    super(message);
    this.name = 'MetaAdsError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
