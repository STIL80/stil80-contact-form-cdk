// Posts the contact form as JSON to the HTTP API. Replace the endpoint with the ContactEndpoint stack output.
const ENDPOINT = 'https://REPLACE-WITH-ContactEndpoint-OUTPUT/contact';
const form = document.getElementById('contact-form');
const msg = document.querySelector('.form-message');
const btn = form.querySelector('button[type="submit"]');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    name: form.elements.name.value.trim(),
    email: form.elements.email.value.trim(),
    message: form.elements.message.value.trim(),
    website: form.elements.website ? form.elements.website.value : '',
  };
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Sending…';
  msg.className = 'form-message';
  msg.textContent = '';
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
  } catch {
    msg.className = 'form-message error';
    msg.textContent = 'Network error. Please check your connection and try again.';
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});
