/**
 * Accessibility test suite (jest-axe) for key components.
 *
 * Runs as part of `npm run test:a11y`. Any axe violation with an impact of
 * "serious" or "critical" fails the test run.
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { axe, toHaveNoViolations } from 'jest-axe';

expect.extend(toHaveNoViolations);

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: jest.fn(),
    replace: jest.fn(),
    refresh: jest.fn(),
    back: jest.fn(),
    forward: jest.fn(),
    prefetch: jest.fn(),
  }),
  usePathname: () => '/pay-fees',
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
}));

jest.mock('next/link', () => {
  const MockLink = ({ children, href, ...rest }) => (
    <a href={typeof href === 'string' ? href : '#'} {...rest}>
      {children}
    </a>
  );
  MockLink.displayName = 'MockLink';
  return MockLink;
});

jest.mock('next/image', () => {
  const MockImage = ({ src, alt, ...rest }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={typeof src === 'string' ? src : ''} alt={alt} {...rest} />
  );
  MockImage.displayName = 'MockImage';
  return MockImage;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SERIOUS_IMPACTS = new Set(['serious', 'critical']);

/**
 * Filter axe results down to serious/critical violations and assert none exist.
 * Also asserts that the scan actually ran.
 */
function expectNoSeriousViolations(results) {
  expect(results).toBeDefined();
  expect(Array.isArray(results.violations)).toBe(true);

  const blocking = results.violations.filter((v) => SERIOUS_IMPACTS.has(v.impact));

  if (blocking.length > 0) {
    const summary = blocking
      .map(
        (v) =>
          `[${v.impact}] ${v.id}: ${v.help}\n  ${v.nodes
            .map((n) => `- ${n.target?.join(' ')}: ${n.failureSummary}`)
            .join('\n  ')}`
      )
      .join('\n');
    throw new Error(`Serious/critical axe violations found:\n${summary}`);
  }
}

async function runAxe(container) {
  const results = await axe(container, {
    rules: {
      // jsdom does not compute real layout/colour, so colour-contrast cannot
      // be evaluated here. It is covered by the Playwright e2e suite.
      'color-contrast': { enabled: false },
    },
  });
  expectNoSeriousViolations(results);
  return results;
}

// ---------------------------------------------------------------------------
// Component imports (after mocks)
// ---------------------------------------------------------------------------

import PaymentForm from '@/components/PaymentForm';
import StudentForm from '@/components/StudentForm';
import ConfirmationModal from '@/components/ConfirmationModal';
import DeleteConfirmModal from '@/components/DeleteConfirmModal';
import Navbar from '@/components/Navbar';
import VerifyPayment from '@/components/VerifyPayment';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Accessibility (jest-axe)', () => {
  describe('PaymentForm', () => {
    it('has no serious or critical axe violations', async () => {
      const { container } = render(
        <PaymentForm
          studentId="student-1"
          studentName="Jane Doe"
          amount={100}
          onSuccess={jest.fn()}
          onCancel={jest.fn()}
        />
      );

      await runAxe(container);
    });

    it('associates labels with form controls', async () => {
      render(
        <PaymentForm
          studentId="student-1"
          studentName="Jane Doe"
          amount={100}
          onSuccess={jest.fn()}
          onCancel={jest.fn()}
        />
      );

      const inputs = document.querySelectorAll('input, select, textarea');
      inputs.forEach((input) => {
        const id = input.getAttribute('id');
        const hasLabel =
          (id && document.querySelector(`label[for="${id}"]`)) ||
          input.getAttribute('aria-label') ||
          input.getAttribute('aria-labelledby');
        expect(hasLabel).toBeTruthy();
      });
    });
  });

  describe('StudentForm', () => {
    it('has no serious or critical axe violations', async () => {
      const { container } = render(
        <StudentForm onSubmit={jest.fn()} onCancel={jest.fn()} />
      );

      await runAxe(container);
    });

    it('associates labels with form controls', async () => {
      render(<StudentForm onSubmit={jest.fn()} onCancel={jest.fn()} />);

      const inputs = document.querySelectorAll('input, select, textarea');
      inputs.forEach((input) => {
        const id = input.getAttribute('id');
        const hasLabel =
          (id && document.querySelector(`label[for="${id}"]`)) ||
          input.getAttribute('aria-label') ||
          input.getAttribute('aria-labelledby');
        expect(hasLabel).toBeTruthy();
      });
    });
  });

  describe('ConfirmationModal', () => {
    it('has no serious or critical axe violations when open', async () => {
      const { container } = render(
        <ConfirmationModal
          isOpen
          title="Confirm payment"
          message="Are you sure you want to proceed?"
          onConfirm={jest.fn()}
          onCancel={jest.fn()}
        />
      );

      await runAxe(container);
    });

    it('exposes dialog semantics and an accessible name', async () => {
      render(
        <ConfirmationModal
          isOpen
          title="Confirm payment"
          message="Are you sure you want to proceed?"
          onConfirm={jest.fn()}
          onCancel={jest.fn()}
        />
      );

      const dialog = screen.getByRole('dialog');
      expect(dialog).toBeInTheDocument();
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      expect(
        dialog.getAttribute('aria-label') ||
          dialog.getAttribute('aria-labelledby')
      ).toBeTruthy();
    });

    it('moves focus into the modal and closes on Escape', async () => {
      const onCancel = jest.fn();
      const user = userEvent.setup();

      render(
        <ConfirmationModal
          isOpen
          title="Confirm payment"
          message="Are you sure you want to proceed?"
          onConfirm={jest.fn()}
          onCancel={onCancel}
        />
      );

      const dialog = screen.getByRole('dialog');
      await waitFor(() => {
        expect(dialog.contains(document.activeElement)).toBe(true);
      });

      await user.keyboard('{Escape}');
      expect(onCancel).toHaveBeenCalled();
    });
  });

  describe('DeleteConfirmModal', () => {
    it('has no serious or critical axe violations when open', async () => {
      const { container } = render(
        <DeleteConfirmModal
          isOpen
          title="Delete student"
          message="This action cannot be undone."
          onConfirm={jest.fn()}
          onCancel={jest.fn()}
        />
      );

      await runAxe(container);
    });

    it('exposes dialog semantics and an accessible name', async () => {
      render(
        <DeleteConfirmModal
          isOpen
          title="Delete student"
          message="This action cannot be undone."
          onConfirm={jest.fn()}
          onCancel={jest.fn()}
        />
      );

      const dialog = screen.getByRole('dialog');
      expect(dialog).toBeInTheDocument();
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      expect(
        dialog.getAttribute('aria-label') ||
          dialog.getAttribute('aria-labelledby')
      ).toBeTruthy();
    });
  });

  describe('Navbar', () => {
    it('has no serious or critical axe violations', async () => {
      const { container } = render(<Navbar />);
      await runAxe(container);
    });

    it('renders a navigation landmark', async () => {
      render(<Navbar />);
      expect(screen.getByRole('navigation')).toBeInTheDocument();
    });
  });

  describe('VerifyPayment', () => {
    it('has no serious or critical axe violations while loading', async () => {
      global.fetch = jest.fn(() => new Promise(() => {}));

      const { container } = render(<VerifyPayment reference="ref-123" />);
      await runAxe(container);
    });

    it('has no serious or critical axe violations on success', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          status: 'success',
          amount: 100,
          reference: 'ref-123',
          studentName: 'Jane Doe',
        }),
      });

      const { container } = render(<VerifyPayment reference="ref-123" />);

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalled();
      });

      await runAxe(container);
    });

    it('has no serious or critical axe violations on failure', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ status: 'failed', message: 'Payment failed' }),
      });

      const { container } = render(<VerifyPayment reference="ref-123" />);

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalled();
      });

      await runAxe(container);
    });
  });
});