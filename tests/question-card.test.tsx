// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MessageProjection } from '../src/core/projection.js';
import { BotMessageView } from '../src/ui/message.js';
import type { BotMessage } from '../src/core/types.js';

afterEach(cleanup);

describe('Bot question card interactions', () => {
  it('submits immediately on single-select without allowOther and supports skipping', async () => {
    const onAnswer = vi.fn(async () => {});
    const message: BotMessage = {
      id: 'q_instant',
      role: 'assistant',
      complete: true,
      parts: [{
        type: 'question',
        questionId: 'q_instant',
        question: 'Choose a format',
        options: ['PDF', 'CSV'],
        questions: [{ question: 'Choose a format', options: ['PDF', 'CSV'], multiSelect: false, allowOther: false }],
        answered: false,
      }],
    };

    render(<BotMessageView message={message} onAnswerQuestion={onAnswer} />);
    expect(screen.queryByRole('button', { name: 'Other' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'PDF' }));
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith('q_instant', 'PDF'));

    onAnswer.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('q_instant', 'Skipped', undefined, { skipped: true }),
    );
  });

  it('requires submit button when allowOther is enabled on a single question', async () => {
    const onAnswer = vi.fn(async () => {});
    const message: BotMessage = {
      id: 'q_other',
      role: 'assistant',
      complete: true,
      parts: [{
        type: 'question',
        questionId: 'q_other',
        question: 'Choose a format',
        options: ['PDF', 'CSV'],
        allowOther: true,
        questions: [{ question: 'Choose a format', options: ['PDF', 'CSV'], multiSelect: false, allowOther: true }],
        answered: false,
      }],
    };

    render(<BotMessageView message={message} onAnswerQuestion={onAnswer} />);
    const submit = screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByRole('radio', { name: 'PDF' }));
    expect(onAnswer).not.toHaveBeenCalled();
    expect(submit.disabled).toBe(false);

    fireEvent.click(screen.getByRole('radio', { name: 'Other' }));
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Choose a format - Other'), { target: { value: 'Markdown' } });
    expect(submit.disabled).toBe(false);

    fireEvent.click(submit);
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith('q_other', 'Markdown', undefined, { answers: [['Markdown']] }),
    );
  });

  it('supports multi-question, multi-select, and per-question allowOther', async () => {
    const onAnswer = vi.fn(async () => {});
    const projection = new MessageProjection();
    projection.apply({
      id: 'be_1',
      type: 'bot.question',
      question_id: 'q_multi',
      question: '1. Channels?\n2. Cadence?',
      options: [],
      questions: [
        { question: 'Channels?', options: ['Feishu', 'Slack'], multi_select: true, allow_other: true },
        { question: 'Cadence?', options: ['Daily', 'Weekly'], multi_select: false, allow_other: false },
      ],
    });
    const [message] = projection.snapshot();

    render(<BotMessageView message={message!} onAnswerQuestion={onAnswer} />);
    // Only Q1 has allow_other=true, so exactly one Other control renders.
    expect(screen.getAllByText('Other')).toHaveLength(1);

    const submit = screen.getByRole('button', { name: 'Submit' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Feishu' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Other' }));
    fireEvent.change(screen.getByLabelText('Channels? - Other'), { target: { value: 'Discord' } });
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByRole('radio', { name: 'Daily' }));
    expect(submit.disabled).toBe(false);

    fireEvent.click(submit);
    await waitFor(() =>
      expect(onAnswer).toHaveBeenCalledWith(
        'q_multi',
        '1. Channels?\n   - Feishu, Discord\n2. Cadence?\n   - Daily',
        undefined,
        { answers: [['Feishu', 'Discord'], ['Daily']] },
      ),
    );
  });

  it('marks projected question card as skipped when user skips', () => {
    const projection = new MessageProjection();
    projection.apply({
      id: 'be_1',
      type: 'bot.question',
      question_id: 'q_skip',
      question: 'Need a summary?',
      options: ['Yes', 'No'],
    });
    projection.apply({
      id: 'be_2',
      type: 'user.message',
      message_id: 'msg_skip',
      question_id: 'q_skip',
      question_skipped: true,
      content: [{ type: 'text', text: 'Skipped' }],
    });

    const questionMessage = projection.snapshot().find(m => m.id === 'q_skip')!;
    const part = questionMessage.parts[0]!;
    expect(part.type).toBe('question');
    if (part.type === 'question') {
      expect(part.answered).toBe(true);
      expect(part.skipped).toBe(true);
    }

    render(<BotMessageView message={questionMessage} />);
    expect(screen.getByRole('status').textContent).toBe('Skipped');
  });
});
