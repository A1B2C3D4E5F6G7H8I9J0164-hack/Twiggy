const $ = (id) => document.getElementById(id);
const money = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
const ALLERGENS = ['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut'];

/** All text goes in through textContent: restaurant data is never parsed as HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined));
  return node;
}

async function api(path, { method, body } = {}) {
  const res = await fetch(`/api${path}`, {
    method: method ?? (body ? 'POST' : 'GET'),
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body && JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message ?? 'Request failed');
  return data;
}

let user = null;
let signingUp = false;
let busy = false;
let events = null;
const orders = new Map();

function addMessage(role, text) {
  const node = el('div', { className: `msg ${role}`, textContent: text });
  $('messages').append(node);
  $('messages').scrollTop = $('messages').scrollHeight;
  return node;
}

function renderCart(cart) {
  const box = $('cart');
  box.replaceChildren();
  const count = cart.items.reduce((s, i) => s + i.quantity, 0);
  $('cartCount').textContent = count;
  if (!cart.items.length) return box.append(el('p', { className: 'muted small', textContent: 'Empty — ask Genie to add something.' }));
  box.append(el('p', { className: 'small', textContent: cart.restaurant.name }));
  for (const item of cart.items) {
    const change = (quantity) => async () => {
      try {
        await api('/cart', { body: { dish_id: item.dish_id, quantity, mode: 'set' } });
      } catch (err) {
        addMessage('system', err.message);
      }
      refreshCart();
    };
    box.append(
      el('div', { className: 'row' },
        el('span', { textContent: item.name }),
        el('span', { className: 'qty' },
          el('span', { className: 'stepper' },
            el('button', { textContent: '−', ariaLabel: `One less ${item.name}`, onclick: change(item.quantity - 1) }),
            el('span', { textContent: item.quantity }),
            el('button', { textContent: '+', ariaLabel: `One more ${item.name}`, onclick: change(item.quantity + 1) })),
          el('span', { className: 'price', textContent: money(item.line_total) }))),
    );
    if (item.unsafe_reason) box.append(el('p', { className: 'error', textContent: `${item.name} ${item.unsafe_reason}. Remove it to order.` }));
  }
  box.append(
    el('div', { className: 'row cart-total' }, el('strong', { textContent: 'Total' }), el('strong', { textContent: money(cart.total) })),
    el('p', { className: 'small', textContent: `~${cart.eta_minutes} min · ${cart.delivery_address}` }),
    el('button', { className: 'full', textContent: 'Review order →', onclick: () => send('checkout') }),
  );
}
const refreshCart = async () => renderCart(await api('/cart'));

function renderOrders() {
  const box = $('orders');
  box.replaceChildren();
  const list = [...orders.values()].sort((a, b) => b.placed_at.localeCompare(a.placed_at)).slice(0, 4);
  if (!list.length) return box.append(el('p', { className: 'muted', textContent: 'No orders yet.' }));
  const steps = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
  for (const o of list) {
    const idx = steps.indexOf(o.status);
    box.append(
      el('div', { className: 'order-card' },
        el('div', { className: 'row' },
          el('span', {},
            el('strong', { textContent: o.restaurant.name }),
            el('span', { className: 'muted', textContent: ` · ${money(o.total)}` }), el('br'),
            el('span', { className: `status${o.status === 'CANCELLED' ? ' cancelled' : ''}`, textContent: o.status.replaceAll('_', ' ') })),
          o.cancellable
            ? el('button', {
                className: 'quiet small', textContent: 'Cancel',
                onclick: async () => {
                  try {
                    orders.set(o.order_id, await api(`/orders/${o.order_id}/cancel`, { method: 'POST' }));
                    renderOrders();
                  } catch (err) {
                    addMessage('system', err.message);
                  }
                },
              })
            : null),
        idx >= 0 ? el('div', { className: 'progress' }, ...steps.map((_, i) => el('span', { className: i <= idx ? 'on' : '' }))) : null),
    );
  }
}

function watchOrders() {
  events?.close();
  events = new EventSource('/api/orders/events');
  events.onmessage = ({ data }) => {
    const { type, order } = JSON.parse(data);
    const changed = orders.get(order.order_id)?.status !== order.status;
    orders.set(order.order_id, order);
    renderOrders();
    if (type === 'status' && changed) {
      addMessage('system', `🛵 ${order.restaurant.name}: ${order.status.replaceAll('_', ' ').toLowerCase()}`);
    }
  };
}

async function send(message) {
  if (busy || !message.trim()) return;
  busy = true;
  $('send').disabled = true;
  addMessage('user', message);
  const list = el('ol');
  const summary = el('summary', { textContent: 'Working…' });
  const trace = el('details', { className: 'trace', open: true }, summary, list);
  const typing = el('span', { className: 'typing' }, el('i'), el('i'), el('i'));
  const bubble = el('div', { className: 'msg assistant' }, typing);
  $('messages').append(trace, bubble);
  const steps = new Map();

  const handle = (e) => {
    if (e.type === 'text') { typing.remove(); bubble.textContent += e.delta; }
    if (e.type === 'error') { typing.remove(); bubble.textContent = e.message; }
    if (e.type === 'tool_start') {
      const item = el('li', {}, el('code', { textContent: `${e.name} ${JSON.stringify(e.args)}` }));
      steps.set(e.id, item);
      list.append(item);
      summary.textContent = `Calling ${e.name.replaceAll('_', ' ')}…`;
    }
    if (e.type === 'tool_end') {
      steps.get(e.id).append(el('span', { className: e.ok ? '' : 'fail', textContent: e.ok ? ` ✓ ${e.ms} ms` : ` ✗ ${e.result.message}` }));
      if (e.ok && ['add_to_cart', 'view_cart'].includes(e.name)) renderCart(e.result);
    }
    if (e.type === 'done') {
      summary.textContent = `${e.toolCalls} tool call${e.toolCalls === 1 ? '' : 's'}${e.mode === 'rules' ? ' · offline planner' : ''}`;
      trace.open = false;
      trace.hidden = e.toolCalls === 0;
    }
    $('messages').scrollTop = $('messages').scrollHeight;
  };

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    });
    if (!res.ok) throw new Error((await res.json()).error.message);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const parts = buffer.split('\n\n');
      buffer = parts.pop();
      for (const part of parts) if (part.startsWith('data:')) handle(JSON.parse(part.slice(5)));
    }
    if ($('speak').checked && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(bubble.textContent), { lang: 'en-IN' }));
    }
  } catch (err) {
    bubble.textContent = err.message;
  }
  busy = false;
  $('send').disabled = false;
  // The chat may have saved a new allergy to the profile.
  await Promise.all([refreshCart(), api('/me').then(fillProfile)]);
}

function fillProfile(me) {
  user = me;
  const form = $('profileForm');
  for (const name of ['diet', 'city', 'address', 'budget']) form.elements[name].value = me[name];
  for (const box of form.querySelectorAll('[name=allergen]')) box.checked = me.allergens.includes(box.value);
  $('who').textContent = `${me.name} · ${me.city}`;
}

function suggestions() {
  const hour = new Date().getHours();
  const meal = hour < 11 ? 'light breakfast' : hour < 16 ? 'lunch under ₹300' : hour < 19 ? 'chaat' : 'dinner under ₹400';
  $('chips').replaceChildren(
    ...[meal, 'kuch teekha, 300 ke andar', 'my usual', 'a dessert'].map((text) =>
      el('button', { className: 'quiet small', textContent: text, onclick: () => send(text) })),
  );
}

async function start() {
  const cities = await api('/cities');
  for (const id of ['signupCity', 'profileCity']) $(id).replaceChildren(...cities.map((c) => el('option', { textContent: c })));
  try {
    fillProfile(await api('/me'));
  } catch {
    $('auth').hidden = false;
    return;
  }
  $('auth').hidden = true;
  $('app').hidden = false;
  $('nav').hidden = false;
  $('mcpUrl').textContent = `${location.origin}/mcp`;
  $('messages').replaceChildren();
  const history = await api('/chat');
  if (!history.length) addMessage('assistant', `Hi ${user.name}! What would you like to eat?`);
  for (const m of history) addMessage(m.role, m.content);
  suggestions();
  orders.clear();
  renderOrders();
  await refreshCart();
  watchOrders();
}

$('allergens').replaceChildren(
  ...ALLERGENS.map((a) =>
    el('label', { className: 'inline' }, el('input', { type: 'checkbox', name: 'allergen', value: a }), ` ${a.replace('_', ' ')} `)),
);

$('authSwitch').onclick = () => {
  signingUp = !signingUp;
  $('signupFields').hidden = !signingUp;
  $('authTitle').textContent = $('authSubmit').textContent = signingUp ? 'Create account' : 'Log in';
  $('authSwitch').textContent = signingUp ? 'Already have an account? Log in' : 'New here? Create an account';
};

$('authForm').onsubmit = async (e) => {
  e.preventDefault();
  $('authError').textContent = '';
  const form = Object.fromEntries(new FormData(e.target));
  const body = signingUp ? { ...form, name: form.name || form.email.split('@')[0] } : { email: form.email, password: form.password };
  try {
    await api(signingUp ? '/auth/signup' : '/auth/login', { body });
    e.target.reset();
    await start();
  } catch (err) {
    $('authError').textContent = err.message;
  }
};

$('logout').onclick = async () => {
  events?.close();
  await api('/auth/logout', { method: 'POST' });
  location.reload();
};

$('chatForm').onsubmit = (e) => {
  e.preventDefault();
  if (busy) return;
  const text = $('input').value;
  $('input').value = '';
  send(text);
};

$('reset').onclick = async () => {
  await api('/chat', { method: 'DELETE' });
  await start();
};

$('profileForm').onsubmit = async (e) => {
  e.preventDefault();
  const data = new FormData(e.target);
  const body = {
    diet: data.get('diet'), city: data.get('city'), budget: Number(data.get('budget')), allergens: data.getAll('allergen'),
  };
  // A new city with the old address would be wrong, so let the server pick that city's centre.
  if (data.get('city') === user.city || data.get('address') !== user.address) body.address = data.get('address');
  try {
    fillProfile(await api('/profile', { method: 'PUT', body }));
    $('profileStatus').textContent = 'Saved.';
    await refreshCart();
  } catch (err) {
    $('profileStatus').textContent = err.message;
  }
};

$('copyMcp').onclick = async () => {
  await navigator.clipboard?.writeText($('mcpUrl').textContent);
  $('copyMcp').textContent = 'Copied!';
  setTimeout(() => { $('copyMcp').textContent = 'Copy'; }, 1400);
};
$('mintToken').onclick = async () => {
  $('token').textContent = (await api('/tokens', { method: 'POST' })).token;
};

const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
if (Recognition) {
  $('mic').hidden = false;
  $('mic').onclick = () => {
    const rec = Object.assign(new Recognition(), { lang: 'en-IN' });
    $('mic').textContent = '⏺';
    // Speech only fills the box: the user reads it and presses Send, so a misheard "yes" can't order.
    rec.onresult = (e) => { $('input').value = e.results[0][0].transcript; $('input').focus(); };
    rec.onend = () => { $('mic').textContent = '🎤'; };
    rec.onerror = () => addMessage('system', "I couldn't hear that. Check microphone permission.");
    rec.start();
  };
}

start();
