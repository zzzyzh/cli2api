function ts(): string {
  return new Date().toLocaleTimeString("en-GB", { hour12: false });
}

export const log = {
  info(msg: string): void {
    console.error(`${ts()} ${msg}`);
  },
  warn(msg: string): void {
    console.error(`${ts()} WARN ${msg}`);
  },
  error(msg: string): void {
    console.error(`${ts()} ERROR ${msg}`);
  },
};
