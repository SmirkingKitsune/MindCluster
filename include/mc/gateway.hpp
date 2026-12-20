#pragma once
#include "core.hpp"

namespace mc {
struct GatewayCall {
    string method, path, model, bytes, content_type, range, instance, cache_salt;
    bool vision = false, audio = false;
};
bool gateway_path(const string &path);
bool supports_gateway(const J &worker, const string &path);
bool supports_gateway(const J &worker, const GatewayCall &call);
J gateway_endpoints(const J &worker);
bool model_alias(const string &name);
bool model_adapter(const J &worker, const string &model);
GatewayCall gateway_request(Request &request);
void gateway_payload(GatewayCall &call, const J &worker);
bool video_id(const string &id);
} // namespace mc
