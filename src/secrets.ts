const unauthorized = (error: unknown) => (error as { status?: unknown } | null | undefined)?.status === 401;

export type WithSecret = <T>(name: string, use: (secret: string) => Promise<T>) => Promise<T>;

export function secretStore(
  read: (name: string) => Promise<string>,
  log: (entry: Record<string, unknown>) => void,
): WithSecret {
  const cache = new Map<string, Promise<string>>();
  const get = (name: string): Promise<string> => {
    let value = cache.get(name);
    if (!value) {
      value = read(name);
      value.catch(() => cache.delete(name));
      cache.set(name, value);
    }
    return value;
  };

  return async (name, use) => {
    const secret = await get(name);
    try {
      return await use(secret);
    } catch (error) {
      if (!unauthorized(error)) throw error;
      cache.delete(name);
      const fresh = await get(name);
      if (fresh === secret) throw error;
      log({ event: "secret-reloaded", parameter: name });
      return use(fresh);
    }
  };
}
