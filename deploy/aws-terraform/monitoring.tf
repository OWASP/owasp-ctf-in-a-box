// Uptime alarm (#593). Off unless `alert_email` is set.
//
// The first real event ran with no CloudWatch alarm at all, and one was built
// by hand with the AWS CLI on the day. This is that alarm, in the module:
//
//   - a Route 53 health check on https://<domain>/health/deep that passes only
//     when the body says "status":"ok" (every 30 s, unhealthy after 3 misses).
//     /health/deep answers 503 the moment Redis or the scorer is down, which
//     is the failure the app's fail-open reads hide from contestants. It goes
//     through the public name, so it also works with the domain behind
//     Cloudflare (SNI is on).
//   - a CloudWatch alarm on that check (2 x 60 s; missing data counts as down,
//     since a check that stopped reporting is not a healthy one), which
//     e-mails `alert_email` through an SNS topic, both on alarm and on
//     recovery.
//
// Route 53 publishes health-check metrics only in us-east-1, so the alarm and
// the topic it notifies are created there whatever `region` is, through the
// provider's per-resource `region` argument. The health check itself is
// global.
//
// AWS e-mails the address a confirmation link first; no alert is delivered
// until it is followed.

locals {
  uptime_alarm = var.alert_email != ""

  // The only region CloudWatch has Route 53 health-check metrics in.
  route53_metrics_region = "us-east-1"
}

resource "aws_route53_health_check" "deep" {
  count = local.uptime_alarm ? 1 : 0

  fqdn              = var.domain
  port              = 443
  type              = "HTTPS_STR_MATCH"
  resource_path     = "/health/deep"
  search_string     = "\"status\":\"ok\""
  request_interval  = 30
  failure_threshold = 3
  enable_sni        = true

  tags = {
    Name = "${var.name}-health-deep"
  }
}

// No customer-managed key: CloudWatch can only publish to a topic encrypted
// with a key whose policy lets it, and the topic carries alarm state changes,
// never event data.
resource "aws_sns_topic" "alerts" {
  count  = local.uptime_alarm ? 1 : 0
  region = local.route53_metrics_region

  name = "${var.name}-alerts"
}

resource "aws_sns_topic_subscription" "alert_email" {
  count  = local.uptime_alarm ? 1 : 0
  region = local.route53_metrics_region

  topic_arn = aws_sns_topic.alerts[0].arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_cloudwatch_metric_alarm" "uptime" {
  count  = local.uptime_alarm ? 1 : 0
  region = local.route53_metrics_region

  alarm_name        = "${var.name}-uptime"
  alarm_description = "https://${var.domain}/health/deep has not answered \"status\":\"ok\" for 2 minutes: Redis or the scorer is down, or the site is unreachable."

  namespace   = "AWS/Route53"
  metric_name = "HealthCheckStatus"
  dimensions = {
    HealthCheckId = aws_route53_health_check.deep[0].id
  }

  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 2
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"

  alarm_actions = [aws_sns_topic.alerts[0].arn]
  ok_actions    = [aws_sns_topic.alerts[0].arn]
}
