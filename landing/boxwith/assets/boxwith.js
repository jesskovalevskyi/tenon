// BoxWith.ai static site: mobile menu + deployment-review form states.
// No analytics, no third-party requests. Progressive: the form also works as a
// plain POST to /contact without this file.
(function () {
  'use strict';

  // --- Mobile menu: Escape closes, focus returns to the button, 44px rows. ---
  var btn = document.querySelector('.menu-btn');
  var wrap = document.querySelector('.menu-wrap');
  if (btn && wrap) {
    function setOpen(open) {
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      btn.setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
      wrap.hidden = !open;
    }
    btn.addEventListener('click', function () {
      setOpen(btn.getAttribute('aria-expanded') !== 'true');
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && btn.getAttribute('aria-expanded') === 'true') {
        setOpen(false);
        btn.focus();
      }
    });
    wrap.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('a')) setOpen(false);
    });
  }

  // --- Deployment review form. ---
  var form = document.querySelector('[data-contact-form]');
  if (!form) return;
  var status = form.querySelector('#contact-status');
  var submit = form.querySelector('button[type="submit"]');
  var submitLabel = submit ? submit.textContent : 'Book a deployment review';

  function fieldError(name, message) {
    var node = form.querySelector('[data-error-for="' + name + '"]');
    var input = form.querySelector('[name="' + name + '"]');
    if (node) {
      node.textContent = message || '';
      if (message) node.removeAttribute('hidden');
      else node.setAttribute('hidden', '');
    }
    if (input) {
      if (message) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
  }

  function showStatus(message, isError) {
    if (!status) return;
    status.textContent = message;
    status.hidden = !message;
    status.setAttribute('role', isError ? 'alert' : 'status');
  }

  function validate() {
    var email = form.querySelector('[name="email"]');
    var size = form.querySelector('[name="team_size"]');
    var blocker = form.querySelector('[name="blocker"]');
    var first = null;
    var ok = true;
    var emailValue = email ? email.value.trim() : '';
    if (!emailValue || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailValue)) {
      fieldError('email', 'Enter a work email.');
      ok = false; first = first || email;
    } else fieldError('email', '');
    if (!size || !size.value) {
      fieldError('team_size', 'Tell us your team size.');
      ok = false; first = first || size;
    } else fieldError('team_size', '');
    if (!blocker || !blocker.value.trim()) {
      fieldError('blocker', "Tell us what your team can't send to a SaaS.");
      ok = false; first = first || blocker;
    } else fieldError('blocker', '');
    if (first && first.focus) first.focus();
    return ok;
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    showStatus('', false);
    if (!validate()) return;
    var data = {
      email: form.querySelector('[name="email"]').value.trim(),
      team_size: form.querySelector('[name="team_size"]').value,
      blocker: form.querySelector('[name="blocker"]').value.trim(),
    };
    if (submit) {
      submit.disabled = true;
      submit.setAttribute('aria-busy', 'true');
      submit.textContent = 'Sending…';
    }
    fetch('/api/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
    }).then(function (res) {
      if (!res.ok) throw new Error('send failed');
      return res.json();
    }).then(function () {
      form.innerHTML = '';
      var ok = document.createElement('div');
      ok.className = 'notice';
      ok.setAttribute('role', 'status');
      ok.textContent = "Thanks. We'll reply within one business day. A calendar link is on its way to " + data.email + '.';
      form.appendChild(ok);
    }).catch(function () {
      if (submit) {
        submit.disabled = false;
        submit.removeAttribute('aria-busy');
        submit.textContent = submitLabel;
      }
      showStatus("That didn't send. Try again, or email hello@boxwith.ai.", true);
    });
  });
})();
