# Contact API contract (stil80.com "Get in Touch")

The endpoint URL is filled in after the staging deploy (stack output `ContactEndpoint`):

| Env     | Endpoint                                                                  | Allowed browser origins                                  |
|---------|---------------------------------------------------------------------------|----------------------------------------------------------|
| staging | `https://<api-id>.execute-api.us-east-1.amazonaws.com/contact` (or `https://contact-api-staging.stil80.com/contact` if the optional custom domain is enabled) | `https://resume-staging.stil80.com`, `https://stil80.com` |
| prod    | same shape, separate API (`Stil80Contact-Prod`)                           | `https://stil80.com`                                     |

## Request

`POST /contact`, `Content-Type: application/json` (this triggers a CORS preflight; the API answers it, allowing only the `Content-Type` header, no credentials; do not send cookies or `credentials: 'include'`).

```json
{ "name": "Ada Lovelace", "email": "ada@example.com", "message": "Hello!", "website": "" }
```

| Field     | Rule                                                                 |
|-----------|----------------------------------------------------------------------|
| `name`    | string, 1-100 chars after trimming                                   |
| `email`   | string, valid address, at most 254 chars                             |
| `message` | string, 1-5000 chars after trimming                                  |
| `website` | **honeypot**. Must be empty for real users. Always include it (empty string). |

Max body ~20 KB. Extra fields are ignored.

## Responses (all JSON)

| Status | Body                    | When                                                                 |
|--------|-------------------------|----------------------------------------------------------------------|
| 200    | `{"ok":true}`           | Sent. **Also returned when the honeypot is filled** (message silently dropped, so bots can't tell). |
| 400    | `{"error":"..."}`       | Validation failed / bad JSON. `error` is safe to show to the user.   |
| 429    | `{"error":"..."}`       | Per-IP limit hit (3 accepted messages per IP per hour).              |
| 500/502| `{"error":"..."}`       | Send or backend failure. Show a generic "try again later".           |
| 429/503| `{"message":"..."}`     | API Gateway throttle (burst 5 / 1 rps) or outage. Not our JSON shape, so handle any non-2xx with a fallback message when `error` is missing. |

## Hiding the honeypot

Do not use `display:none` or `type="hidden"` (many bots skip those); move it off-screen and keep it out of the tab order and out of password managers/screen readers:

```html
<div class="hp-field" aria-hidden="true">
  <label for="website">Leave this field empty</label>
  <input type="text" id="website" name="website" tabindex="-1" autocomplete="off">
</div>
<style>
  .hp-field { position:absolute; left:-10000px; top:auto; width:1px; height:1px; overflow:hidden; }
</style>
```

## Example `fetch()` with decent UX

```js
const ENDPOINT = 'https://<REPLACE-WITH-ContactEndpoint-OUTPUT>/contact';
const form = document.getElementById('contact-form');
const msg  = document.querySelector('.form-message');
const btn  = form.querySelector('button[type="submit"]');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    name:    form.elements.name.value.trim(),
    email:   form.elements.email.value.trim(),
    message: form.elements.message.value.trim(),
    website: form.elements.website ? form.elements.website.value : '',
  };
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Sending…';
  msg.className = 'form-message'; msg.textContent = '';
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      msg.className = 'form-message success';
      msg.textContent = 'Thanks! Your message has been sent.';
      form.reset();
    } else {
      msg.className = 'form-message error';
      msg.textContent = res.status === 429
        ? 'Too many messages right now. Please try again in a bit.'
        : (data.error || 'Sorry, something went wrong. Please try again later.');
    }
  } catch (err) {
    msg.className = 'form-message error';
    msg.textContent = 'Network error. Please check your connection and try again.';
  } finally {
    btn.disabled = false; btn.textContent = label;
  }
});
```

Notes: keep the script in its own `.js` file (for example `site/js/contact-form.js`) and keep the `.form-message` element. The staging CloudFront CSP only allows `connect-src 'self'` plus the API origin, and `script-src 'self'` (no inline scripts), so put the code in a `.js` file, not an inline `<script>`.
