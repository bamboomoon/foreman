/** 界面和主进程之间：调用、读状态、操作时的忙碌和报错 */
import { notifications } from "@mantine/notifications";
import { useCallback, useEffect, useRef, useState } from "react";
import { API, type Api, type DesktopState, type Reply } from "../../shared/desktop.ts";

declare global {
  interface Window {
    foreman: {
      call(name: string, args: unknown[]): Promise<Reply>;
      onChanged(listener: () => void): () => void;
      onOpen(listener: (at: { repo: string; ref: string }) => void): () => void;
    };
  }
}

const call = (name: string) => async (...args: unknown[]) => {
  const reply = await window.foreman.call(name, args);
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
};
export const api = Object.fromEntries(API.map((name) => [name, call(name)])) as unknown as Api;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
export const fail = (error: unknown) => notifications.show({ color: "red", title: "没有成功", message: messageOf(error), autoClose: 10_000 });
export const openUrl = (url: string) => void api.openExternal(url).catch(fail);
export const openSession = (id: string) => void api.openSession(id).catch(fail);

/** 主进程有变化就重读；另外定时读，让“已用多久”跟着走 */
export function useDesktop(): { state: DesktopState | undefined; reload(): Promise<void> } {
  const [state, setState] = useState<DesktopState>();
  const reload = useCallback(async () => setState(await api.state()), []);
  useEffect(() => {
    const read = () => void reload().catch(fail);
    read();
    const timer = setInterval(read, 15_000);
    const off = window.foreman.onChanged(read);
    return () => { clearInterval(timer); off(); };
  }, [reload]);
  return { state, reload };
}

/** 做一件事：期间不让重复点，失败时报原因。返回成没成功 */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const run = async (action: () => Promise<unknown>, done?: string): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    try {
      await action();
      if (done) notifications.show({ message: done, color: "teal" });
      return true;
    } catch (error) {
      fail(error);
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return { busy, run };
}

export type Load<T> = { data?: T; error?: string };
export function useLoad<T>(key: string, read: () => Promise<T>): Load<T> & { reload(): void } {
  const [result, setResult] = useState<Load<T> & { for?: string }>({});
  const [turn, setTurn] = useState(0);
  const latest = useRef(read);
  latest.current = read;
  const id = `${key} ${turn}`;
  useEffect(() => {
    let live = true;
    latest.current().then((data) => live && setResult({ data, for: id }), (error: unknown) => live && setResult({ error: messageOf(error), for: id }));
    return () => { live = false; };
  }, [id]);
  return { ...(result.for === id ? result : {}), reload: () => setTurn((n) => n + 1) };
}
