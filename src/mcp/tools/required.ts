export function required<T>(value: T | undefined, field: string): T {
  if (value === undefined || (typeof value === "string" && !value.trim()))
    throw new Error(`${field} is required`);
  return value;
}
