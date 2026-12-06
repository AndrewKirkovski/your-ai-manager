async function api(path, options = {}) {
    const response = await fetch(path, {...options, credentials: 'same-origin'});
    if (response.status === 401 || response.status === 503) {
        const configured = response.status !== 503;
        document.getElementById('loginPanel').hidden = false;
        document.getElementById('adminApp').hidden = true;
        document.getElementById('loginForm').hidden = !configured;
        document.getElementById('loginMessage').textContent = configured ? 'Enter the dashboard token to log in.' : 'Dashboard login is not configured. Set WEB_AUTH_TOKEN on the bot.';
        throw new Error(configured ? 'Login required' : 'Dashboard login is not configured');
    }
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || `Request failed (${response.status})`);
    }
    return response;
}

async function initializeAdmin() {
    try {
        await api('/api/dash/users');
        document.getElementById('loginPanel').hidden = true;
        document.getElementById('adminApp').hidden = false;
        await Promise.all([loadUsers(), loadKnownModels().then(loadTokenUsage), loadStickers(true), loadDashboard()]);
    } catch (error) {
        document.getElementById('loginMessage').textContent = error.message;
    }
}

document.getElementById('loginForm').addEventListener('submit', async event => {
    event.preventDefault();
    const field = document.getElementById('loginToken');
    try {
        await api('/api/login', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({token: field.value})});
        field.value = '';
        await initializeAdmin();
    } catch (error) { document.getElementById('loginMessage').textContent = error.message; }
});
document.getElementById('logout').addEventListener('click', async () => {
    try { await api('/api/logout', {method: 'POST'}); }
    finally {
        document.getElementById('loginPanel').hidden = false;
        document.getElementById('loginForm').hidden = false;
        document.getElementById('adminApp').hidden = true;
        document.getElementById('loginMessage').textContent = 'Logged out.';
    }
});

void initializeAdmin();
