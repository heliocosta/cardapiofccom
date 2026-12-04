# Single Redirect Rules for HTTPS enforcement + geo-routing (9 of 10 free-plan rules). Apply per zone.
# Keep in sync with cloudflare/redirect-rules.json.
variable "zone_id" { type = string }

locals {
  crawler_exclusion = "not (http.user_agent contains \"Googlebot\" or http.user_agent contains \"Google-InspectionTool\" or http.user_agent contains \"GoogleOther\" or http.user_agent contains \"Chrome-Lighthouse\" or http.user_agent contains \"bingbot\" or http.user_agent contains \"DuckDuckBot\" or http.user_agent contains \"YandexBot\" or http.user_agent contains \"Baiduspider\" or http.user_agent contains \"Applebot\" or http.user_agent contains \"OAI-SearchBot\" or http.user_agent contains \"GPTBot\" or http.user_agent contains \"PerplexityBot\" or http.user_agent contains \"ClaudeBot\" or http.user_agent contains \"facebookexternalhit\" or http.user_agent contains \"WhatsApp\" or http.user_agent contains \"Twitterbot\" or http.user_agent contains \"LinkedInBot\" or http.user_agent contains \"Google-Extended\" or http.user_agent contains \"BingPreview\" or http.user_agent contains \"MicrosoftPreview\" or http.user_agent contains \"ChatGPT-User\" or http.user_agent contains \"Claude-SearchBot\" or http.user_agent contains \"Claude-User\" or http.user_agent contains \"Perplexity-User\" or http.user_agent contains \"Meta-ExternalAgent\" or http.user_agent contains \"Meta-ExternalFetcher\")"
  path_filter       = "(http.request.uri.path eq \"/\" or http.request.uri.path eq \"/search\" or http.request.uri.path eq \"/favourites\" or http.request.uri.path eq \"/favorites\" or http.request.uri.path eq \"/my_agenda\" or http.request.uri.path eq \"/reminder\" or http.request.uri.path eq \"/settings\" or http.request.uri.path eq \"/matches/\" or http.request.uri.path eq \"/teams/\" or http.request.uri.path eq \"/leagues/\" or starts_with(http.request.uri.path, \"/match/\") or starts_with(http.request.uri.path, \"/team/\") or starts_with(http.request.uri.path, \"/league/\") or starts_with(http.request.uri.path, \"/leagues/\") or http.request.uri.path eq \"/channels\" or http.request.uri.path eq \"/channels/\" or http.request.uri.path eq \"/blog\" or http.request.uri.path eq \"/blog/\" or starts_with(http.request.uri.path, \"/blog/\"))"
  geo_targets = [
    { country = "GB", prefix = "/en-gb" },
    { country = "IE", prefix = "/en-ie" },
    { country = "BR", prefix = "/pt-br" },
    { country = "PT", prefix = "/pt-pt" },
    { country = "AR", prefix = "/es-ar" },
    { country = "US", prefix = "/en-us" },
    { country = "CN", prefix = "/zh-cn" },
    { country = "JP", prefix = "/ja" },
  ]
}

resource "cloudflare_ruleset" "cardapiofc_geo_redirects" {
  zone_id = var.zone_id
  name    = "cardapiofc geo-routing"
  kind    = "zone"
  phase   = "http_request_dynamic_redirect"

  rules {
    description = "Force HTTPS (301)"
    action      = "redirect"
    expression  = "http.host eq \"cardapiofc.com\" and not ssl"
    action_parameters {
      from_value {
        status_code           = 301
        preserve_query_string = true
        target_url {
          expression = "concat(\"https://\", http.host, http.request.uri.path)"
        }
      }
    }
  }

  dynamic "rules" {
    for_each = local.geo_targets
    content {
      description = "Geo-route ${rules.value.country} to ${rules.value.prefix}/"
      action      = "redirect"
      expression  = "(ip.src.country eq \"${rules.value.country}\") and ${local.crawler_exclusion} and not http.request.uri.query contains \"edition=\" and not http.cookie contains \"cfc_edition=\" and ${local.path_filter}"
      action_parameters {
        from_value {
          status_code           = 302
          preserve_query_string = true
          target_url {
            expression = "concat(\"${rules.value.prefix}\", http.request.uri.path)"
          }
        }
      }
    }
  }
}
