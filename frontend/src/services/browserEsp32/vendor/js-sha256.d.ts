declare const sha256: {
  create(): { update(input: Uint8Array): void; hex(): string };
};
export default sha256;
