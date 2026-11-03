// Adds a sender account (POST /api/senders). The server uses its Ethereal SMTP credentials and
// verifies them before saving, so this can take a few seconds.
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import type { SenderAccountDto } from '@reachinbox/shared';
import { createSender } from '@/api/endpoints';
import { Button } from '@/components/ui/Button';
import { Field } from '@/components/ui/Field';
import { describedBy, inputClass } from '@/components/ui/field-styles';
import { useToast } from '@/components/toast/toast-context';
import { toApiError } from '@/lib/errors';

const schema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email('Enter a valid email address')),
  displayName: z.string().trim().min(1, 'Display name is required').max(100),
});
type Values = z.infer<typeof schema>;

export function AddSenderForm({
  onCreated,
  onCancel,
}: {
  onCreated: (sender: SenderAccountDto) => void;
  onCancel?: () => void;
}) {
  const toast = useToast();
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { email: '', displayName: '' },
  });

  const onSubmit = async (values: Values) => {
    try {
      const sender = await createSender(values);
      toast.success('Sender added', `${sender.displayName} <${sender.email}>`);
      onCreated(sender);
    } catch (err) {
      const e = toApiError(err);
      if (e.code === 'SENDER_EXISTS') setError('email', { message: e.message });
      else setError('root', { message: e.message });
    }
  };

  return (
    // Not a <form>: this can render inside the compose form, and forms can't be nested.
    <div className="space-y-3 rounded-lg border border-line bg-canvas p-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="sender-email" label="From address" error={errors.email?.message}>
          <input
            id="sender-email"
            type="email"
            autoComplete="off"
            placeholder="outreach@yourcompany.com"
            className={inputClass(Boolean(errors.email))}
            {...describedBy('sender-email', errors.email?.message)}
            {...register('email')}
          />
        </Field>
        <Field id="sender-name" label="Display name" error={errors.displayName?.message}>
          <input
            id="sender-name"
            type="text"
            placeholder="Outreach Team"
            className={inputClass(Boolean(errors.displayName))}
            {...describedBy('sender-name', errors.displayName?.message)}
            {...register('displayName')}
          />
        </Field>
      </div>
      {errors.root && (
        <p role="alert" className="text-sm text-red-600">
          {errors.root.message}
        </p>
      )}
      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button
          size="sm"
          variant="primary"
          loading={isSubmitting}
          onClick={() => void handleSubmit(onSubmit)()}
        >
          {isSubmitting ? 'Verifying SMTP…' : 'Add sender'}
        </Button>
      </div>
    </div>
  );
}
