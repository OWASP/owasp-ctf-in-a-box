// Uptime alarm. Off unless `alert_email` is set. When set it adds:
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
//
// Route 53's health checkers reach the ALB from AWS's published
// ROUTE53_HEALTHCHECKS ranges. With `web_ingress_cidrs` narrowed for a
// private event, those ranges are let in on 443 as well; otherwise the check
// could never pass and the alarm would mail "down" for the whole event.

locals {
  uptime_alarm = var.alert_email != ""

  // The ALB is narrowed below the whole internet, so the health checkers need
  // a rule of their own.
  health_checker_ingress = local.uptime_alarm && !contains(var.web_ingress_cidrs, "0.0.0.0/0")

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

// Read only when the checkers need their own rule. Every region's ranges:
// Route 53 runs its checkers from several regions, whatever `region` is.
data "aws_ip_ranges" "route53_healthchecks" {
  count = local.health_checker_ingress ? 1 : 0

  services = ["route53_healthchecks"]
}

resource "aws_vpc_security_group_ingress_rule" "alb_https_route53_healthchecks" {
  for_each = toset(local.health_checker_ingress ? data.aws_ip_ranges.route53_healthchecks[0].cidr_blocks : [])

  security_group_id = aws_security_group.alb.id
  description       = "HTTPS from Route 53 health checkers (uptime alarm)"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = each.value
}

