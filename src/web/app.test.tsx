// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestApp, type TestApp } from '../server/test-helpers';

// The real client against the real server: `fetch` is routed to the Hono app,
// so these tests cover the contract between the two, end to end.
let t: TestApp;

beforeEach(() => {
  t = createTestApp({ registration: 'invite' });
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => t.app.request(String(input), init));
  localStorage.clear();
  window.location.hash = '';
  vi.resetModules();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  t.close();
});

async function start(): Promise<void> {
  document.body.innerHTML = '<div id="root"></div>';
  // jsdom reports English; the suite reads the French interface.
  localStorage.setItem('memories.locale', 'fr');
  await import('./main');
}

const field = (label: string | RegExp) => screen.findByLabelText(label);
const type = async (label: string | RegExp, value: string) => fireEvent.change(await field(label), { target: { value } });
const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));

async function signUp(name: string): Promise<void> {
  await type('Votre prénom', name);
  await type('E-mail', `${name.toLowerCase()}@example.test`);
  await type(/^Mot de passe/, `password-${name}`);
  // With an invitation the same words also label the tab above the form: submit with the last one.
  fireEvent.click((await screen.findAllByRole('button', { name: 'Créer un compte' })).at(-1)!);
}

describe('the app, from first launch to a shared memory', () => {
  it('creates the first account, a notebook and a memory, then finds it again', async () => {
    await start();
    await screen.findByText(/créez le premier/);
    await signUp('Alex');

    await click('Nouveau carnet');
    await type('Nom du carnet', 'Lou');
    await click('Créer');

    // The empty notebook invites to write; the + button opens the form.
    await screen.findByText(/Ce carnet est vide/);
    fireEvent.click(await screen.findByRole('link', { name: 'Nouveau souvenir' }));

    fireEvent.click(await screen.findByRole('radio', { name: 'Petite phrase' }));
    await type('Date', '2026-03-14');
    await type('Ce qui a été dit', 'Papa, la lune, elle nous suit !');
    const tags = await screen.findByPlaceholderText(/Prénom, lieu/);
    fireEvent.change(tags, { target: { value: 'Lune' } });
    fireEvent.keyDown(tags, { key: 'Enter' });
    await click('Enregistrer');

    // Saved: the memory page shows it in full.
    await screen.findByText('Papa, la lune, elle nous suit !');
    await screen.findByText('samedi 14 mars 2026');
    await screen.findByText('Noté par Alex');
    expect(t.ctx.db.prepare('SELECT kind, occurred_on FROM memories').all()).toEqual([
      { kind: 'quote', occurred_on: '2026-03-14' },
    ]);

    // Back in the timeline, filtering by kind and searching both find it.
    window.location.hash = `#/n/${(t.ctx.db.prepare('SELECT id FROM notebooks').get() as { id: string }).id}`;
    await screen.findByText('mars 2026');
    fireEvent.click(await screen.findByRole('button', { name: /Étapes/ }));
    await screen.findByText('Aucun souvenir ne correspond.');
    fireEvent.click(await screen.findByRole('button', { name: /Petites phrases/ }));
    await screen.findByText('Papa, la lune, elle nous suit !');
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'girafe' } });
    await screen.findByText('Aucun souvenir ne correspond.');
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'lune sui' } });
    await screen.findByText('Papa, la lune, elle nous suit !');
  });

  it('lets a second parent join through an invitation link and see the same memories', async () => {
    const alex = await t.register('alex');
    const nb = (await (await t.call('POST', '/api/notebooks', { token: alex.token, body: { name: 'Lou' } })).json()) as { id: string };
    await t.call('POST', `/api/notebooks/${nb.id}/memories`, {
      token: alex.token,
      body: { kind: 'first_time', title: 'Premiers pas', occurredOn: '2026-05-02' },
    });
    const invite = (await (await t.call('POST', `/api/notebooks/${nb.id}/invites`, { token: alex.token })).json()) as { token: string };

    window.location.hash = `#/invite/${invite.token}`;
    await start();
    await screen.findByText('alex vous invite à partager le carnet');
    await screen.findByText('Lou');
    await signUp('Sam');

    // The new account lands on its home page, with the shared notebook in it.
    fireEvent.click(await screen.findByRole('link', { name: /Lou/ }));
    await screen.findByText('Premiers pas');
    await waitFor(() =>
      expect(t.ctx.db.prepare("SELECT COUNT(*) AS n FROM notebook_members WHERE role = 'member'").get()).toEqual({ n: 1 }),
    );
  });

  it('refuses a wrong password with a readable message', async () => {
    await t.register('alex');
    await start();
    await type('E-mail', 'alex@example.test');
    await type('Mot de passe', 'not-the-password');
    await click('Se connecter');
    await screen.findByText('E-mail ou mot de passe incorrect.');
    // Without an invitation, no account can be created on this server.
    await screen.findByText(/il faut une invitation/);
    expect(screen.queryByRole('button', { name: 'Créer un compte' })).toBeNull();
  });
});
