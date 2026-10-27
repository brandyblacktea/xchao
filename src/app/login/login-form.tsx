"use client";

import { useActionState } from "react";

import { login, type LoginState } from "./actions";

const initialState: LoginState = {};

export function LoginForm({ next, authDisabled }: { next: string; authDisabled: boolean }) {
  const [state, formAction, pending] = useActionState(login, initialState);

  return (
    <form action={formAction} className="mt-8 space-y-4">
      <input type="hidden" name="next" value={next} />

      {authDisabled ? (
        <p className="text-sm leading-6 text-[var(--color-ink-soft)]">
          本地开发未设置 APP_PASSWORD，直接进入即可。线上必须设置，否则整站拒绝服务。
        </p>
      ) : (
        <label className="block">
          <span className="text-sm text-[var(--color-ink-soft)]">口令</span>
          <input
            type="password"
            name="password"
            autoComplete="current-password"
            autoFocus
            required
            className="mt-2 w-full rounded-sm border border-[var(--color-ink-soft)]/40 bg-white/60 px-3 py-2 outline-none focus:border-[var(--color-gold)]"
          />
        </label>
      )}

      {state.error ? (
        <p role="alert" className="text-sm text-[var(--color-cinnabar)]">
          {state.error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={pending}
        className="w-full rounded-sm bg-[var(--color-ink)] px-4 py-2 text-[var(--color-paper)] transition-opacity hover:opacity-90 disabled:opacity-50"
      >
        {pending ? "验看中…" : "入朝"}
      </button>
    </form>
  );
}
