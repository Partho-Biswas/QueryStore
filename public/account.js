document.addEventListener('DOMContentLoaded', () => {
    document.documentElement.setAttribute('data-theme', localStorage.getItem('theme') || 'dark');

    const byId = (id) => document.getElementById(id);

    const logOut = () => {
        localStorage.removeItem('token');
        localStorage.removeItem('username');
        window.location.href = 'auth.html';
    };

    if (!localStorage.getItem('token')) {
        logOut();
        return;
    }

    // Returns the answer, or throws an error with a message for the user
    const send = async (path, body) => {
        let response;
        try {
            response = await fetch(`/api/account${path}`, {
                method: body ? 'POST' : 'GET',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${localStorage.getItem('token')}`,
                },
                body: body && JSON.stringify(body),
            });
        } catch {
            throw new Error('Could not connect to the server.');
        }
        if (response.status === 401) logOut();
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || 'Something went wrong. Please try again.');
        return data;
    };

    const showMessage = (id, text, isError = false) => {
        byId(id).textContent = text;
        byId(id).classList.toggle('text-danger', isError);
        byId(id).classList.toggle('text-success', !isError);
    };

    // Runs action when the form is sent, holds the button meanwhile, and shows what comes of it
    const onSubmit = (formId, messageId, action) => {
        const form = byId(formId);
        const button = form.querySelector('button[type="submit"]');
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            showMessage(messageId, '');
            button.disabled = true;
            try {
                showMessage(messageId, await action(form) || '');
            } catch (error) {
                showMessage(messageId, error.message, true);
            } finally {
                button.disabled = false;
            }
        });
    };

    // --- Email ---

    let confirmationId;
    const showEmailStep = (step) => {
        byId('email-form').classList.toggle('d-none', step !== 'email');
        byId('email-code-form').classList.toggle('d-none', step !== 'code');
        byId('email-form').reset();
        byId('email-code-form').reset();
        if (step === 'code') byId('email-code').focus();
    };

    onSubmit('email-form', 'email-message', async () => {
        const data = await send('/email', {
            email: byId('new-email').value.trim(),
            currentPassword: byId('email-current-password').value,
        });
        confirmationId = data.confirmationId;
        showEmailStep('code');
        return data.message;
    });

    onSubmit('email-code-form', 'email-message', async () => {
        const data = await send('/email/confirm', { confirmationId, code: byId('email-code').value.trim() });
        byId('account-email').textContent = data.email;
        showEmailStep('email');
        return data.message;
    });

    byId('email-back-button').addEventListener('click', () => {
        showMessage('email-message', '');
        showEmailStep('email');
    });

    // --- Password ---

    onSubmit('password-form', 'password-message', async (form) => {
        const newPassword = byId('new-password').value;
        if (newPassword !== byId('confirm-new-password').value) throw new Error('Passwords do not match.');

        const data = await send('/password', { currentPassword: byId('current-password').value, newPassword });
        localStorage.setItem('token', data.token); // the old login has ended, also on this device
        form.reset();
        return data.message;
    });

    // --- Delete account ---

    onSubmit('delete-form', 'delete-message', async () => {
        if (!confirm('Delete your account and all your queries for good? This cannot be undone.')) return;
        await send('/delete', { currentPassword: byId('delete-current-password').value });
        localStorage.removeItem('rememberMe');
        localStorage.removeItem('loginIdentifier');
        alert('Your account was deleted.');
        logOut();
    });

    // --- Initial Load ---

    send('').then(({ username, email }) => {
        byId('account-username').textContent = username;
        byId('account-email').textContent = email || 'not set';
    }).catch((error) => {
        byId('account-error').textContent = error.message;
    });
});
