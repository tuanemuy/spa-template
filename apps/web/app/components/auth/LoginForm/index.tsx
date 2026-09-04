import { type FormEvent, useEffect, useId, useState } from "react";
import { authClient } from "@/auth/client";
import { displayError } from "@/presentation/errorDisplay";
import { validateInput } from "@/presentation/validator";
import { signInSchema, signUpSchema } from "../schema";

const validateSignIn = validateInput(signInSchema);
const validateSignUp = validateInput(signUpSchema);

type SocialProvider = "github" | "google";

const PROVIDER_LABEL: Record<SocialProvider, string> = {
  github: "GitHub",
  google: "Google",
};

function isSocialProvider(value: unknown): value is SocialProvider {
  return value === "github" || value === "google";
}

type Props = {
  /** Where an OAuth round trip lands; the login page, which then continues. */
  callbackPath: string;
  onSignedIn: (user: { id: string }) => void;
};

/**
 * Email + password (sign in or sign up) and whichever social providers
 * the server has credentials for — asked from `/api/auth-config` so the
 * buttons match the deployment rather than the build.
 */
export function LoginForm({ callbackPath, onSignedIn }: Props) {
  const [mode, setMode] = useState<"signIn" | "signUp">("signIn");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [providers, setProviders] = useState<readonly SocialProvider[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const emailId = useId();
  const passwordId = useId();
  const nameId = useId();

  useEffect(() => {
    let cancelled = false;
    fetch("/api/auth-config")
      .then((response) => response.json())
      .then((config: { socialProviders?: unknown[] }) => {
        if (cancelled) return;
        setProviders((config.socialProviders ?? []).filter(isSocialProvider));
      })
      .catch(() => {
        // Unreachable server: password sign-in still shows and fails loudly.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setMessage(null);
    setBusy(true);
    try {
      const result =
        mode === "signIn"
          ? await authClient.signIn.email(validateSignIn({ email, password }))
          : await authClient.signUp.email(
              validateSignUp({ email, password, name }),
            );
      if (result.error) {
        setMessage(result.error.message ?? "ログインに失敗しました");
        return;
      }
      onSignedIn(result.data.user);
    } catch (cause) {
      setMessage(displayError(cause));
    } finally {
      setBusy(false);
    }
  };

  const social = async (provider: SocialProvider) => {
    setMessage(null);
    setBusy(true);
    const callbackURL = `${window.location.origin}${callbackPath}`;
    const result = await authClient.signIn.social({
      provider,
      callbackURL,
      errorCallbackURL: `${window.location.origin}/login?error=${provider}`,
    });
    if (result.error) {
      setMessage(result.error.message ?? "ログインに失敗しました");
      setBusy(false);
    }
  };

  return (
    <div>
      <form onSubmit={(event) => void onSubmit(event)}>
        {mode === "signUp" ? (
          <p>
            <label htmlFor={nameId}>名前</label>
            <input
              id={nameId}
              name="name"
              type="text"
              autoComplete="name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={64}
              required
            />
          </p>
        ) : null}
        <p>
          <label htmlFor={emailId}>メールアドレス</label>
          <input
            id={emailId}
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
          />
        </p>
        <p>
          <label htmlFor={passwordId}>パスワード</label>
          <input
            id={passwordId}
            name="password"
            type="password"
            autoComplete={
              mode === "signIn" ? "current-password" : "new-password"
            }
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            minLength={8}
            maxLength={128}
            required
          />
        </p>
        <button type="submit" disabled={busy}>
          {mode === "signIn" ? "ログイン" : "アカウントを作成"}
        </button>
        <p role="alert" className="text-red-500" aria-live="polite">
          {message ?? ""}
        </p>
      </form>
      <p>
        {mode === "signIn" ? (
          <button type="button" onClick={() => setMode("signUp")}>
            アカウントを作成する
          </button>
        ) : (
          <button type="button" onClick={() => setMode("signIn")}>
            既存のアカウントでログインする
          </button>
        )}
      </p>
      {providers.length > 0 ? (
        <ul>
          {providers.map((provider) => (
            <li key={provider}>
              <button
                type="button"
                disabled={busy}
                onClick={() => void social(provider)}
              >
                {PROVIDER_LABEL[provider]} でログイン
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
