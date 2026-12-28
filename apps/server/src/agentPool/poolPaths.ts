const mapStrings = (value: unknown, map: (text: string) => string): unknown => {
  if (typeof value === "string") return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (typeof value !== "object" || value === null) return value;
  const prototype = Object.getPrototypeOf(value);
  // Dates and other class instances hold no paths.
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [map(key), mapStrings(item, map)]),
  );
};

/**
 * Shows the agent its copy where the project's machine names the project, and the reverse. The
 * copy's folder is unique, so it is replaced wherever it appears. The project's folder is any
 * path, so `/work/app` must leave `/work/app-2` and `/work/app.old` alone.
 */
export const makePoolPaths = (input: {
  readonly copyRoot: string;
  readonly projectRoot: string;
}) => {
  const { copyRoot } = input;
  const projectRoot = input.projectRoot.replace(/(?<=.)\/+$/u, "");
  const escaped = projectRoot.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const project = new RegExp(`(?<![\\w.~-])${escaped}(?![\\w-]|\\.\\w)`, "gu");
  const outgoing = (text: string) => text.replaceAll(copyRoot, () => projectRoot);
  return {
    toProject: <Value>(value: Value) => mapStrings(value, outgoing) as Value,
    toCopy: <Value>(value: Value) =>
      mapStrings(value, (text) => text.replace(project, () => copyRoot)) as Value,
    /** Text still being written can end in the middle of the copy's path; that part waits. */
    withoutPartialPath: (text: string) => {
      for (let length = Math.min(copyRoot.length - 1, text.length); length > 1; length -= 1) {
        if (copyRoot.startsWith(text.slice(-length))) return text.slice(0, -length);
      }
      return text;
    },
  };
};

export type PoolPaths = ReturnType<typeof makePoolPaths>;
