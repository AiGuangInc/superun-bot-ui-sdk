// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBotHttpTransport } from '../src/core/http.js';
import type { BotConnectorCard, BotConnectorCardAction, BotMessage } from '../src/core/types.js';
import { BotMessageContent } from '../src/ui/message.js';
import { botUIChinese } from '../src/ui/types.js';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const future = '2099-01-01T00:00:00Z';

function connectorMessage(card: Partial<BotConnectorCard> = {}, groupId?: string): BotMessage {
  return {
    id: 'card_1', role: 'assistant', complete: true, ...(groupId ? { groupId } : {}),
    parts: [{ type: 'connector', card: { id: 'card_1', key: 'gh', actionId: 'act_1', status: 'authorization_required', expiresAt: future, ...card } }],
  };
}

describe('CLI connector cards', () => {
  it('copies the device code, opens the page, and polls until the card settles', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const opened = vi.spyOn(window, 'open').mockReturnValue(null);
    const copy = vi.fn(async () => {});
    const finish = vi.fn(async () => ({ status: 'pending' }));
    const action: BotConnectorCardAction = {
      type: 'bot.connector.device_flow/v1', displayName: 'GitHub CLI',
      verificationUri: 'https://github.com/login/device', userCode: 'ABCD-1234', intervalSeconds: 3,
    };
    render(<BotMessageContent message={connectorMessage()} onLoadConnectorAction={async () => action}
      onFinishConnector={finish} onCopyConnectorCode={copy} />);

    await screen.findByText('ABCD-1234');
    expect(screen.getByText('GitHub CLI')).toBeTruthy();
    expect(screen.getByText('gh')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Copy code and open page/ }));
    expect(opened).toHaveBeenCalledWith('https://github.com/login/device', '_blank', 'noopener,noreferrer');
    await waitFor(() => expect(copy).toHaveBeenCalledWith('ABCD-1234'));
    expect(screen.getByRole('status').textContent).toContain('Waiting for browser confirmation');

    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ id: 'card_1' }));
    // Silent polls never surface "still waiting" errors.
    expect(screen.queryByRole('alert')).toBeNull();

    finish.mockResolvedValue({ status: 'connected' });
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    const calls = finish.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
    expect(finish.mock.calls.length).toBe(calls);
  });

  it('submits a managed-login verification code and explains rejected codes', async () => {
    const finish = vi.fn(async () => ({ status: 'pending', reason: 'login_code_rejected', detail: 'Code expired' }));
    render(<BotMessageContent message={connectorMessage({ key: 'supabase' })}
      onLoadConnectorAction={async () => ({
        type: 'bot.connector.managed_login/v1', displayName: 'Supabase CLI',
        verificationUri: 'https://supabase.com/dashboard/cli/login?session_id=1', codeInput: true,
      })}
      onFinishConnector={finish} />);

    const input = await screen.findByPlaceholderText('Paste the code from the page…');
    const submit = screen.getByRole('button', { name: 'Submit code' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(input, { target: { value: ' 8899AABB ' } });
    fireEvent.click(submit);
    await waitFor(() => expect(finish).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'card_1' }), false, undefined, { verificationCode: '8899AABB' },
    ));
    expect((await screen.findByRole('alert')).textContent).toBe('Code expired');
  });

  it('validates and saves secret_env fields without leaking values into the conversation', async () => {
    const submit = vi.fn(async () => ({ status: 'connected' }));
    const finish = vi.fn(async () => ({ status: 'cancelled' }));
    render(<BotMessageContent labels={botUIChinese} message={connectorMessage({ key: 'wrangler' }, 'grp_1')}
      onLoadConnectorAction={async () => ({
        type: 'bot.connector.secret_env/v1', displayName: 'Cloudflare',
        fields: [
          { name: 'CLOUDFLARE_API_TOKEN', label: 'API Token', helpUrl: 'https://dash.cloudflare.com/profile/api-tokens' },
          { name: 'CLOUDFLARE_ACCOUNT_ID', label: 'Account ID', secret: false, required: false },
        ],
      })}
      onSubmitConnectorSecrets={submit} onFinishConnector={finish} />);

    const token = await screen.findByPlaceholderText('CLOUDFLARE_API_TOKEN') as HTMLInputElement;
    expect(token.type).toBe('password');
    expect((screen.getByPlaceholderText('CLOUDFLARE_ACCOUNT_ID') as HTMLInputElement).type).toBe('text');
    expect(screen.getByRole('link', { name: /获取方式/ }).getAttribute('href')).toBe('https://dash.cloudflare.com/profile/api-tokens');

    fireEvent.click(screen.getByRole('button', { name: '保存并验证' }));
    expect((await screen.findByRole('alert')).textContent).toBe('请填写必填项：API Token');
    expect(submit).not.toHaveBeenCalled();

    fireEvent.change(token, { target: { value: ' cf_secret ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存并验证' }));
    await waitFor(() => expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'card_1' }), { CLOUDFLARE_API_TOKEN: 'cf_secret' }, expect.objectContaining({ groupId: 'grp_1' }),
    ));
  });

  it('falls back to the OAuth card when no CLI action is available', async () => {
    const authorize = vi.fn(async () => {});
    const load = vi.fn(async () => ({ type: 'bot.connector.oauth/v1' as const, authorizationUrl: 'https://example.com/oauth' }));
    render(<BotMessageContent message={connectorMessage({ key: 'GitHub' })}
      onLoadConnectorAction={load} onAuthorizeConnector={authorize} onFinishConnector={async () => {}} />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Cancel', 'Check authorization', 'Authorize']);
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(authorize).toHaveBeenCalledTimes(1));
  });

  it('shows the manual login hint and hides the CLI body once connected', async () => {
    const finish = vi.fn(async () => ({ status: 'connected' }));
    const action = async () => ({
      type: 'bot.connector.cli_login/v1' as const, displayName: 'Custom CLI', loginHint: 'Run `custom login` in the sandbox.',
    });
    const view = render(<BotMessageContent message={connectorMessage({ key: 'custom' })}
      onLoadConnectorAction={action} onFinishConnector={finish} />);
    await screen.findByText('Run `custom login` in the sandbox.');
    view.rerender(<BotMessageContent message={connectorMessage({ key: 'custom', status: 'connected' })}
      onLoadConnectorAction={action} onFinishConnector={finish} />);
    expect(screen.queryByText('Run `custom login` in the sandbox.')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('Connected');
  });
});

describe('CLI connector transport', () => {
  it('sends verification codes and Vault secrets to the card endpoints', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ status: 'connected' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }));
    const transport = createBotHttpTransport({ baseUrl: 'https://gateway.test/bot-runtime', fetch });
    await transport.finishConnectorCardAction!('bot', 'conv', 'card', 'act', false, { verificationCode: ' 1234 ', groupId: 'grp' });
    await transport.finishConnectorCardAction!('bot', 'conv', 'card', 'act', true, { verificationCode: '1234' });
    await transport.submitConnectorCardSecrets!('bot', 'conv', 'card', 'act', { TOKEN: 'x' });
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    const [first, second, third] = calls as [[string, RequestInit], [string, RequestInit], [string, RequestInit]];
    expect(first[0]).toBe('https://gateway.test/bot-runtime/bots/bot/conversations/conv/connector-cards/card/action?group_id=grp');
    expect(JSON.parse(String(first[1].body))).toEqual({ actionId: 'act', cancel: false, verificationCode: '1234' });
    expect(JSON.parse(String(second[1].body))).toEqual({ actionId: 'act', cancel: true });
    expect(third[0]).toBe('https://gateway.test/bot-runtime/bots/bot/conversations/conv/connector-cards/card/secrets');
    expect(JSON.parse(String(third[1].body))).toEqual({ actionId: 'act', secrets: { TOKEN: 'x' } });
  });
});
