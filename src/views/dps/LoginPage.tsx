import "../../styles/login.css";
import { AppNavigation } from "../AppShell";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { type FormEvent, useRef, useState } from "react";
import { finishLogin } from "../../browser/navigation";
import { plainError } from "../../shared/errors";

export default function LoginPage() {
  const field = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Read from the form: a password manager can fill the field without a change event.
    const password = new FormData(event.currentTarget).get("password");
    setLoading(true);
    setError("");
    try {
      const response = await fetch("/api/dps/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.error ?? "Login failed");
      finishLogin();
    } catch (caught) {
      setError(caught instanceof Error ? plainError(caught.message) : "Login failed");
      field.current?.focus();
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <AppNavigation mode="login" scope="all" />
      <main className="login-shell">
        <form data-first-answer="login" className="login-card" onSubmit={submit}>
          <h1>rift-delta private pages</h1>
          <p>
            Enter the access password to open Coach.
          </p>
          <label>
            <span>Access password</span>
            <Input
              ref={field}
              autoFocus
              required
              name="password"
              type="password"
              autoComplete="current-password"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "login-error" : undefined}
            />
          </label>
          {error && <p id="login-error" role="alert" className="field-error">{error}</p>}
          <Button type="submit" disabled={loading}>
            {loading ? "Checking…" : "Enter"}
          </Button>
          <small>
            Private tester access. Riot credentials and raw match archives stay server-side.
          </small>
        </form>
      </main>
    </>
  );
}
