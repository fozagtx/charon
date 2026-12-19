export class RefusalError extends Error {
  constructor(public rule: string, message: string) { super(`${rule}: ${message}`); this.name = 'RefusalError'; }
}
export class BlockedError extends Error {
  constructor(message: string) { super(message); this.name = 'BlockedError'; }
}
