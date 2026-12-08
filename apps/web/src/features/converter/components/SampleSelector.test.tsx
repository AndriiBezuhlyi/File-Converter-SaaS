import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SampleSelector } from './SampleSelector';

describe('trusted sample selection', () => {
  it('offers only bundled sample IDs, without a file picker, and submits the selected direction', async () => {
    const user = userEvent.setup();
    const submit = vi.fn();
    const { container } = render(<SampleSelector onConvert={submit} />);
    expect(container.querySelector('input[type=file]')).toBeNull();
    expect(screen.getByText(/Власні файли/)).toBeVisible();
    await user.click(screen.getByLabelText('Градієнт PNG → JPG'));
    await user.click(screen.getByRole('button', { name: 'Конвертувати зразок' }));
    expect(submit).toHaveBeenCalledWith({ sampleId: 'gradient-png', name: 'sample-gradient.png' });
  });
  it('prevents submission while access is pending', () => {
    render(<SampleSelector />);
    expect(screen.getByRole('button', { name: 'Конвертувати зразок' })).toBeDisabled();
  });
});
