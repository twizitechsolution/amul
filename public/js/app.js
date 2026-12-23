window.Gritzo = {
  toast(msg, duration = 2200) {
    let el = document.getElementById('gToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'gToast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove('show'), duration);
  },

  async api(url, opts = {}) {
    if (url === '/api/me' && (!opts.method || opts.method.toUpperCase() === 'GET') && window.__USER_ME__) {
      const data = window.__USER_ME__;
      window.__USER_ME__ = null;
      return { status: 200, ok: true, ...data };
    }
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      ...opts,
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Invalid server response' }));
    if (res.status === 401 && !url.includes('/auth/')) {
      window.location.href = '/h5/pages/reset/login';
      throw new Error('Unauthorized');
    }
    return { status: res.status, ...data };
  },

  formatINR(num) {
    const n = Number(num || 0);
    return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  },

  renderBottomNav(activeKey) {
    const nav = document.getElementById('bottomNav');
    if (!nav) return;
    const icons = {
      home: `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4.5 10.6L11.2 4.6C11.66 4.18 12.34 4.18 12.8 4.6L19.5 10.6C19.82 10.88 20 11.29 20 11.72V18.5C20 19.6 19.1 20.5 18 20.5H14.5V15.2C14.5 14.37 13.83 13.7 13 13.7H11C10.17 13.7 9.5 14.37 9.5 15.2V20.5H6C4.9 20.5 4 19.6 4 18.5V11.72C4 11.29 4.18 10.88 4.5 10.6Z" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M9.5 20.5V15.2C9.5 14.37 10.17 13.7 11 13.7H13C13.83 13.7 14.5 14.37 14.5 15.2V20.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
      invite: `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="3.5" y="9" width="17" height="4" rx="1.4" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.75"/><path d="M5.5 13H18.5V18.5C18.5 19.6 17.6 20.5 16.5 20.5H7.5C6.4 20.5 5.5 19.6 5.5 18.5V13Z" fill="currentColor" fill-opacity="0.1" stroke="currentColor" stroke-width="1.75"/><path d="M12 9V20.5" stroke="currentColor" stroke-width="1.75"/><path d="M12 9C12 6.8 10.1 4.5 8.1 4.5C6.9 4.5 6.2 5.3 6.2 6.3C6.2 7.8 8.3 9 12 9Z" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.7"/><path d="M12 9C12 6.8 13.9 4.5 15.9 4.5C17.1 4.5 17.8 5.3 17.8 6.3C17.8 7.8 15.7 9 12 9Z" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.7"/></svg>`,
      team: `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="9" cy="8.2" r="3.4" fill="currentColor" fill-opacity="0.16" stroke="currentColor" stroke-width="1.75"/><path d="M3 19.2C3 15.7 5.7 13.4 9 13.4C12.3 13.4 15 15.7 15 19.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="16.8" cy="9.2" r="2.6" fill="currentColor" fill-opacity="0.12" stroke="currentColor" stroke-width="1.65"/><path d="M16.2 13.9C19 14.1 21 16 21 18.8" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
      mine: `<svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><circle cx="12" cy="12" r="9.2" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-width="1.75"/><circle cx="12" cy="9.6" r="3" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.75"/><path d="M6.6 18.7C7.8 16.2 9.7 14.9 12 14.9C14.3 14.9 16.2 16.2 17.4 18.7" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>`,
    };
    const items = [
      { key: 'home', label: 'Home', href: '/app/home' },
      { key: 'invite', label: 'Share', href: '/app/invite' },
      { key: 'team', label: 'Team', href: '/app/team' },
      { key: 'mine', label: 'Account', href: '/app/mine' },
    ];
    nav.innerHTML = items
      .map(
        (it) => `
      <div class="nav-item ${it.key === activeKey ? 'active' : ''}" onclick="location.href='${it.href}'">
        <span class="nav-icon-wrap">${icons[it.key]}</span>
        <span>${it.label}</span>
      </div>`
      )
      .join('');
  },
};
