(() => {
  const showError = (form, message) => {
    let output = form.querySelector('[data-auth-error]');
    if (!output) {
      output = document.createElement('p');
      output.dataset.authError = 'true';
      output.setAttribute('role', 'alert');
      output.style.cssText = 'color:#a32626;font-size:13px;margin:10px 0';
      form.prepend(output);
    }
    output.textContent = message;
  };

  const openPasswordChange = () => {
    const root = document.getElementById('modalRoot');
    if (!root) return;
    root.innerHTML = `<div class="modal-backdrop" onclick="if(event.target===this)this.remove()"><div class="modal"><h2>Change password</h2><p class="intro">Choose a strong password that is at least 12 characters long.</p><form data-netlify-password-form><div class="field"><label>Current password</label><input name="currentPassword" type="password" required autocomplete="current-password"></div><div class="field"><label>New password</label><input name="newPassword" type="password" required minlength="12" autocomplete="new-password"></div><div class="modal-actions"><button type="button" class="button secondary" onclick="document.getElementById('modalRoot').replaceChildren()">Cancel</button><button type="submit" class="button primary">Update password</button></div></form></div></div>`;
  };

  fetch('/api/health', { cache: 'no-store' })
    .then((response) => response.ok ? response.json() : null)
    .then((health) => {
      if (!health?.authMode) return;

      document.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target.closest('[data-netlify-password-change]') : null;
        if (target) openPasswordChange();
      }, true);

      document.addEventListener('submit', async (event) => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !form.matches('[data-netlify-password-form]')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const button = form.querySelector('button[type="submit"]');
        if (button) button.disabled = true;
        try {
          const response = await fetch('/api/auth/change-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({
              currentPassword: form.elements.currentPassword.value,
              newPassword: form.elements.newPassword.value,
            }),
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Unable to change password.');
          form.innerHTML = '<p class="status-box" role="status">Password updated successfully.</p><div class="modal-actions"><button type="button" class="button primary" onclick="document.getElementById(\'modalRoot\').replaceChildren()">Close</button></div>';
        } catch (error) {
          showError(form, error.message || 'Unable to change password. Try again.');
        } finally {
          if (button?.isConnected) button.disabled = false;
        }
      }, true);

      document.addEventListener('submit', async (event) => {
        const form = event.target;
        if (!(form instanceof HTMLFormElement) || !form.elements.login || !form.elements.password) return;
        event.preventDefault();
        event.stopImmediatePropagation();

        const modalTitle = form.closest('.modal')?.querySelector('h2')?.textContent || '';
        const role = /administrator/i.test(modalTitle) ? 'admin' : /staff/i.test(modalTitle) ? 'staff' : 'resident';
        const button = form.querySelector('button[type="submit"],button:not([type])');
        if (button) button.disabled = true;
        try {
          const response = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({
              login: form.elements.login.value,
              password: form.elements.password.value,
              role,
              remember: Boolean(form.elements.remember?.checked),
            }),
          });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || 'Unable to sign in.');
          const session = JSON.stringify({ id: result.user.id });
          if (form.elements.remember?.checked) {
            localStorage.setItem('salawagan_remembered_session', session);
            sessionStorage.removeItem('salawagan_session');
          } else {
            sessionStorage.setItem('salawagan_session', session);
            localStorage.removeItem('salawagan_remembered_session');
          }
          window.location.reload();
        } catch (error) {
          showError(form, error.message || 'Unable to sign in. Try again.');
        } finally {
          if (button?.isConnected) button.disabled = false;
        }
      }, true);

      document.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target.closest('[onclick*="signOut"]') : null;
        if (target) {
          fetch('/api/auth/logout', {
            method: 'POST',
            credentials: 'same-origin',
          }).catch((error) => console.error('Sign-out request failed.', error));
        }
      }, true);

      const addPasswordChangeButtons = () => {
        document.querySelectorAll('[onclick*="signOut"]').forEach((logout) => {
          if (logout.parentElement?.querySelector('[data-netlify-password-change]')) return;
          const button = document.createElement('button');
          button.type = 'button';
          button.dataset.netlifyPasswordChange = 'true';
          button.className = logout.classList.contains('nav-item') ? 'nav-item' : 'button secondary small';
          button.textContent = 'Change password';
          logout.before(button);
        });
      };
      new MutationObserver(addPasswordChangeButtons).observe(document.body, { childList: true, subtree: true });
      addPasswordChangeButtons();
    })
    .catch((error) => console.error('Could not check the deployment authentication mode.', error));
})();
