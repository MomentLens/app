export interface DateTimeFieldProps {
  // `<screen>.<field>` (D-198). Android's two fields are `<id>.date` and `<id>.time`.
  testID: string;
  // The row's title on iOS, "Starts" or "Ends".
  label: string;
  // The two outlined fields' labels on Android, "Start date" and "Start time".
  dateLabel: string;
  timeLabel: string;
  value: Date;
  onChange: (value: Date) => void;
  error?: string;
}
