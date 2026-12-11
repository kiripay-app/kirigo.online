-- Each sign-in is tied to a secret cookie kept only by the browser/app that started it (stored here as a hash), so a
-- sign-in number seen in a link or copied cookie can't be finished anywhere else. Also used by "Sign in with the
-- KiriPay app" from the KiriGo Driver app.
ALTER TABLE auth_states ADD COLUMN bind_hash TEXT;
