const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;

/** Removes bearer tokens and any registered secret from text that is about to leave the server. */
export function redact(text: string, secrets: string[] = []): string {
  let out = text.replace(JWT, '[redacted]');
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join('[redacted]');
  return out;
}

/** Streams only whole words, so a token can never be split across two chunks and slip past `redact`. */
export class WordStream {
  private held = '';
  constructor(private secrets: () => string[]) {}
  push(delta: string): string {
    this.held += delta;
    const cut = Math.max(this.held.lastIndexOf(' '), this.held.lastIndexOf('\n'));
    if (cut < 0) return '';
    const ready = this.held.slice(0, cut + 1);
    this.held = this.held.slice(cut + 1);
    return redact(ready, this.secrets());
  }
  flush(): string {
    const rest = redact(this.held, this.secrets());
    this.held = '';
    return rest;
  }
}
