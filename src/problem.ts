/** Something the caller can put right. Its message is safe to show. */
export class Problem extends Error {
  constructor(message: string, readonly status = 422) {
    super(message)
  }
}
