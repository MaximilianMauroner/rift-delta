import "../../styles/login.css";
import { AppNavigation } from "../AppShell";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { type FormEvent, useState } from "react";
import { loginDestination } from "./loginDestination.ts";

export default function LoginPage() {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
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
      window.location.assign(loginDestination(window.location.search));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Login failed");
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
              autoFocus
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          {error && <div className="error">{error}</div>}
          <Button type="submit" disabled={loading || !password}>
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
