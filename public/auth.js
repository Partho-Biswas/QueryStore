document.addEventListener('DOMContentLoaded', () => {
    const loginForm = document.getElementById('login-form');
    const signupForm = document.getElementById('signup-form');
    const loginIdentifierInput = document.getElementById('login-identifier');
    const loginPasswordInput = document.getElementById('login-password');
    const signupUsernameInput = document.getElementById('signup-username');
    const signupEmailInput = document.getElementById('signup-email');
    const signupPasswordInput = document.getElementById('signup-password');
    const signupConfirmPasswordInput = document.getElementById('signup-confirm-password');
    const loginErrorDiv = document.getElementById('login-error');
    const signupErrorDiv = document.getElementById('signup-error');
    const signupSuccessDiv = document.getElementById('signup-success');
    const signupButton = document.getElementById('signup-button');
    const confirmForm = document.getElementById('confirm-form');
    const confirmCodeInput = document.getElementById('confirm-code');
    const confirmButton = document.getElementById('confirm-button');
    const resendSignupCodeButton = document.getElementById('resend-signup-code-button');
    const changeSignupDetailsButton = document.getElementById('change-signup-details-button');
    const togglePassword = document.getElementById('toggle-password');
    const rememberMe = document.getElementById('remember-me');

    // --- Reset Password Elements ---
    const forgotForm = document.getElementById('forgot-form');
    const resetCodeForm = document.getElementById('reset-code-form');
    const checkCodeButton = document.getElementById('check-code-button');
    const resetForm = document.getElementById('reset-form');
    const resetUsernameInput = document.getElementById('reset-username');
    const resetEmailInput = document.getElementById('reset-email');
    const resetCodeInput = document.getElementById('reset-code');
    const resetPasswordInput = document.getElementById('reset-password');
    const resetConfirmPasswordInput = document.getElementById('reset-confirm-password');
    const sendCodeButton = document.getElementById('send-code-button');
    const resendCodeButton = document.getElementById('resend-code-button');
    const resetPasswordButton = document.getElementById('reset-password-button');
    const resetErrorDiv = document.getElementById('reset-error');
    const resetSuccessDiv = document.getElementById('reset-success');
    const forgotPasswordLink = document.getElementById('forgot-password-link');
    const backToLoginLink = document.getElementById('back-to-login-link');
    const resetTabButton = document.getElementById('pills-reset-tab');
    const loginTabButton = document.getElementById('pills-login-tab');

    // --- Core Functions ---

    // Password visibility toggle
    if (togglePassword) {
        togglePassword.addEventListener('click', function () {
            const type = loginPasswordInput.getAttribute('type') === 'password' ? 'text' : 'password';
            loginPasswordInput.setAttribute('type', type);
            const icon = this.querySelector('i');
            icon.classList.toggle('bi-eye-slash');
            icon.classList.toggle('bi-eye');
        });
    }

    const prefillRememberedUser = () => {
        if (localStorage.getItem('rememberMe') === 'true') {
            loginIdentifierInput.value = localStorage.getItem('loginIdentifier') || '';
            rememberMe.checked = true;
        }
    };
    
    // Reset tab has three steps: 'email' (ask for a code), 'code' (enter it), and 'password' (see the username
    // and choose a new password)
    const showResetStep = (step) => {
        forgotForm.classList.toggle('d-none', step !== 'email');
        resetCodeForm.classList.toggle('d-none', step !== 'code');
        resetForm.classList.toggle('d-none', step !== 'password');
        if (step === 'code') {
            resetCodeInput.value = '';
            resetCodeInput.focus();
        }
        if (step === 'password') resetPasswordInput.focus();
    };

    // Signup has two steps: 'details', and 'code' (enter the code that was emailed)
    const showSignupStep = (step) => {
        signupForm.classList.toggle('d-none', step !== 'details');
        confirmForm.classList.toggle('d-none', step !== 'code');
        if (step === 'code') {
            confirmForm.reset();
            confirmCodeInput.focus();
        }
    };

    // For password resets the server sends at most one code per minute, so hold the button for the same time
    const resendTimers = new Map(); // button -> timer
    const startResendCountdown = (button) => {
        let seconds = 60;
        clearInterval(resendTimers.get(button));
        const tick = () => {
            button.disabled = seconds > 0;
            button.textContent = seconds > 0 ? `Send a new code (${seconds}s)` : 'Send a new code';
            if (seconds-- <= 0) clearInterval(resendTimers.get(button));
        };
        tick();
        resendTimers.set(button, setInterval(tick, 1000));
    };

    // Resets forms and messages
    const clearAllForms = () => {
        if (loginForm) loginForm.reset();
        if (signupForm) {
            signupForm.reset();
            showSignupStep('details');
        }
        if (forgotForm) forgotForm.reset();
        if (resetForm) {
            resetCodeForm.reset();
            resetForm.reset();
            resetPasswordButton.disabled = false;
            showResetStep('email');
        }
        if (loginErrorDiv) loginErrorDiv.textContent = '';
        if (signupErrorDiv) signupErrorDiv.textContent = '';
        if (signupSuccessDiv) signupSuccessDiv.textContent = '';
        if (resetErrorDiv) resetErrorDiv.textContent = '';
        if (resetSuccessDiv) resetSuccessDiv.textContent = '';
    };

    const handleLoginSuccess = (data) => {
        localStorage.setItem('token', data.token);
        localStorage.setItem('username', data.user.username);
        window.location.href = 'index.html';
    };

    // --- Page Initialization ---

    // Older versions saved the password here in plain text; delete any that is left
    localStorage.removeItem('loginPassword');

    // Redirect if already logged in
    if (localStorage.getItem('token')) {
        window.location.href = 'index.html';
        return;
    }

    // Clear forms whenever any tab is shown (Login, Signup, or Reset)
    document.querySelectorAll('button[data-bs-toggle="pill"]').forEach(tabEl => {
        tabEl.addEventListener('shown.bs.tab', (event) => {
            clearAllForms();
            // After clearing, if we are showing the login tab, pre-fill it.
            if(event.target.id === 'pills-login-tab') {
                prefillRememberedUser();
            }
        });
    });

    // Initial load: Pre-fill the login form if 'Remember Me' was checked
    prefillRememberedUser();


    // --- Event Listeners ---

    // Forgot Password Link
    if (forgotPasswordLink && resetTabButton) {
        forgotPasswordLink.addEventListener('click', (e) => {
            e.preventDefault();
            const resetTab = new bootstrap.Tab(resetTabButton);
            resetTab.show();
        });
    }

    // Back to Login Link
    if (backToLoginLink && loginTabButton) {
        backToLoginLink.addEventListener('click', (e) => {
            e.preventDefault();
            const loginTab = new bootstrap.Tab(loginTabButton);
            loginTab.show();
        });
    }

    // Step 1: request a reset code by email (also used by "Send a new code")
    const requestResetCode = async () => {
        resetErrorDiv.textContent = '';
        resetSuccessDiv.textContent = '';
        sendCodeButton.disabled = true;

        try {
            const response = await fetch('/api/forgot-password', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: resetEmailInput.value.trim() }),
            });
            const data = await response.json();

            if (response.ok) {
                resetSuccessDiv.textContent = data.message;
                showResetStep('code');
                startResendCountdown(resendCodeButton);
            } else {
                resetErrorDiv.textContent = data.message || 'Could not send the code.';
            }
        } catch (error) {
            console.error('Error requesting reset code:', error);
            resetErrorDiv.textContent = 'Could not connect to the server.';
        } finally {
            sendCodeButton.disabled = false;
        }
    };

    if (forgotForm) {
        forgotForm.addEventListener('submit', (e) => {
            e.preventDefault();
            requestResetCode();
        });
        resendCodeButton.addEventListener('click', requestResetCode);
    }

    // Step 2: check the code, and get the username
    if (resetCodeForm) {
        resetCodeForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            resetErrorDiv.textContent = '';
            resetSuccessDiv.textContent = '';
            checkCodeButton.disabled = true;

            try {
                const response = await fetch('/api/reset-password/check', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ email: resetEmailInput.value.trim(), code: resetCodeInput.value.trim() }),
                });
                const data = await response.json();

                if (response.ok) {
                    resetUsernameInput.value = data.username;
                    showResetStep('password');
                } else {
                    resetErrorDiv.textContent = data.message || 'Could not check the code.';
                }
            } catch (error) {
                console.error('Error checking reset code:', error);
                resetErrorDiv.textContent = 'Could not connect to the server.';
            } finally {
                checkCodeButton.disabled = false;
            }
        });
    }

    // Step 3: submit the code with the new password
    if (resetForm) {
        resetForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            resetErrorDiv.textContent = '';
            resetSuccessDiv.textContent = '';

            const newPassword = resetPasswordInput.value;
            if (newPassword !== resetConfirmPasswordInput.value) {
                resetErrorDiv.textContent = 'Passwords do not match.';
                return;
            }

            resetPasswordButton.disabled = true;
            try {
                const response = await fetch('/api/reset-password', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        email: resetEmailInput.value.trim(),
                        code: resetCodeInput.value.trim(),
                        newPassword,
                    }),
                });
                const data = await response.json();

                if (response.ok) {
                    resetSuccessDiv.textContent = data.message;
                    setTimeout(() => new bootstrap.Tab(loginTabButton).show(), 2000);
                } else {
                    resetErrorDiv.textContent = data.message || 'Error resetting password.';
                    if (response.status === 400) showResetStep('code'); // the code expired in the meantime
                    resetPasswordButton.disabled = false;
                }
            } catch (error) {
                console.error('Error during password reset:', error);
                resetErrorDiv.textContent = 'Could not connect to the server.';
                resetPasswordButton.disabled = false;
            }
        });
    }

    // Signup step 1: send the details, and get a code by email (also used by "Send a new code")
    let signupConfirmationId;
    const requestSignupCode = async () => {
        signupErrorDiv.textContent = '';
        signupSuccessDiv.textContent = '';
        signupButton.disabled = true;
        resendSignupCodeButton.disabled = true;

        try {
            const response = await fetch('/signup', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: signupUsernameInput.value.trim(),
                    email: signupEmailInput.value.trim(),
                    password: signupPasswordInput.value,
                }),
            });
            const data = await response.json();

            if (response.ok) {
                signupConfirmationId = data.confirmationId;
                signupSuccessDiv.textContent = data.message;
                showSignupStep('code');
                startResendCountdown(resendSignupCodeButton);
            } else {
                signupErrorDiv.textContent = data.message || 'An unknown error occurred during signup.';
                resendSignupCodeButton.disabled = false;
            }
        } catch (error) {
            console.error('Error during signup:', error);
            signupErrorDiv.textContent = 'Could not connect to the server.';
            resendSignupCodeButton.disabled = false;
        } finally {
            signupButton.disabled = false;
        }
    };

    if (signupForm) {
        signupForm.addEventListener('submit', (e) => {
            e.preventDefault();
            signupErrorDiv.textContent = '';

            const username = signupUsernameInput.value.trim();
            const email = signupEmailInput.value.trim();
            const password = signupPasswordInput.value;
            const confirmPassword = signupConfirmPasswordInput.value;

            if (!username || !email || !password || !confirmPassword) {
                signupErrorDiv.textContent = 'All fields are required.';
                return;
            }

            if (password !== confirmPassword) {
                signupErrorDiv.textContent = 'Passwords do not match.';
                return;
            }

            requestSignupCode();
        });
        resendSignupCodeButton.addEventListener('click', requestSignupCode);
        changeSignupDetailsButton.addEventListener('click', () => {
            signupErrorDiv.textContent = '';
            signupSuccessDiv.textContent = '';
            showSignupStep('details');
        });

        // Signup step 2: create the account with the emailed code
        confirmForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            signupErrorDiv.textContent = '';
            signupSuccessDiv.textContent = '';
            confirmButton.disabled = true;

            // The details are still in the form of step 1
            const username = signupUsernameInput.value.trim();
            const password = signupPasswordInput.value;

            try {
                const signupResponse = await fetch('/api/signup/confirm', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ confirmationId: signupConfirmationId, code: confirmCodeInput.value.trim() }),
                });

                if (!signupResponse.ok) {
                    const errorData = await signupResponse.json();
                    // Someone took the username or email in the meantime, so the details must change
                    if (signupResponse.status === 409) showSignupStep('details');
                    throw new Error(errorData.message || 'An unknown error occurred during signup.');
                }

                // Automatically log the user in after successful signup
                const loginResponse = await fetch('/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ identifier: username, password }),
                });

                if (!loginResponse.ok) {
                    throw new Error('Signup successful, but failed to automatically log in.');
                }

                const loginData = await loginResponse.json();
                alert('Sign up successful! You are now logged in.');
                handleLoginSuccess(loginData);

            } catch (error) {
                console.error('Error during signup process:', error);
                signupErrorDiv.textContent = error.message;
            } finally {
                confirmButton.disabled = false;
            }
        });
    }

    // Login Form Submission
    if (loginForm) {
        loginForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            loginErrorDiv.textContent = '';

            const identifier = loginIdentifierInput.value.trim();
            const password = loginPasswordInput.value;

            if (!identifier || !password) {
                loginErrorDiv.textContent = 'Both fields are required.';
                return;
            }

            try {
                const response = await fetch('/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ identifier, password, rememberMe: rememberMe.checked }),
                });

                if (response.ok) {
                    const data = await response.json();
                    
                    if (rememberMe.checked) {
                        localStorage.setItem('rememberMe', 'true');
                        localStorage.setItem('loginIdentifier', identifier);
                    } else {
                        localStorage.removeItem('rememberMe');
                        localStorage.removeItem('loginIdentifier');
                    }

                    handleLoginSuccess(data);
                } else {
                    const errorData = await response.json();
                    loginErrorDiv.textContent = errorData.message || 'Invalid credentials.';
                }
            } catch (error) {
                console.error('Error during login:', error);
                loginErrorDiv.textContent = 'Could not connect to the server.';
            }
        });
    }
});
