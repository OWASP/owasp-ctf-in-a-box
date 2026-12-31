- **Added: an uptime alarm in the AWS module (#593).** Set `alert_email` and
  the stack gets a Route 53 health check on `https://<domain>/health/deep` and
  a CloudWatch alarm that e-mails that address through SNS after 2 minutes of
  failures, and again on recovery. Follow the confirmation link AWS e-mails
  before the event, or no alert is delivered. If you built this alarm by hand
  for an earlier event, delete the hand-built one once the module's is in
  place. Without `alert_email` nothing changes.
