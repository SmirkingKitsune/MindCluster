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
// Why a worker that serves the call's endpoint can't take its images or audio, else "".
string gateway_refusal(const J &worker, const GatewayCall &call);
J gateway_endpoints(const J &worker);
// Whether a worker takes images in a message.
bool reads_images(const J &worker);
bool model_alias(const string &name);
bool model_adapter(const J &worker, const string &model);
GatewayCall gateway_request(Request &request);
void gateway_payload(GatewayCall &call, const J &worker);
// How long a call may wait for the worker's reply to start, in milliseconds.
long gateway_deadline(const string &path, const J &worker, long configured);
bool video_id(const string &id);
} // namespace mc
