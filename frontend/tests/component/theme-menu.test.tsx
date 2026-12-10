import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ThemeMenu } from '../../src/renderer/features/chat/presentation/shell/rail/ThemeMenu';

afterEach(cleanup);

const gear = () => screen.getByRole('button', { name: 'Settings' });

describe('theme menu', () => {
  it('opens from the gear, with the current choice checked and focused', () => {
    render(<ThemeMenu value="light" onChange={() => undefined} />);
    expect(gear().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(gear());
    expect(gear().getAttribute('aria-expanded')).toBe('true');
    const light = screen.getByRole('radio', { name: 'Light' }) as HTMLInputElement;
    expect(light.checked).toBe(true);
    expect(document.activeElement).toBe(light);
    expect(screen.getAllByRole('radio').map((r) => (r as HTMLInputElement).value)).toEqual(['system', 'light', 'dark']);
  });

  it('closes on Escape and returns focus to the gear', () => {
    render(<ThemeMenu value="system" onChange={() => undefined} />);
    fireEvent.click(gear());
    fireEvent.keyDown(screen.getByRole('radio', { name: 'System' }), { key: 'Escape' });
    expect(screen.queryByRole('radio')).toBeNull();
    expect(document.activeElement).toBe(gear());
  });

  it('closes on an outside click, and on a second click of the gear', () => {
    render(<ThemeMenu value="system" onChange={() => undefined} />);
    fireEvent.click(gear());
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(gear());
    fireEvent.click(gear());
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('reports the chosen theme', () => {
    const onChange = vi.fn();
    render(<ThemeMenu value="system" onChange={onChange} />);
    fireEvent.click(gear());
    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith('dark');
  });

  it('shows a save error inside the popover', () => {
    render(<ThemeMenu value="system" onChange={() => undefined} error="The theme could not be saved." />);
    fireEvent.click(gear());
    expect(screen.getByRole('alert').textContent).toBe('The theme could not be saved.');
  });
});
