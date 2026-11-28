class KnowAmazonApi {
  name = 'knowAmazonApi';
  displayName = 'KnowAmazon API';
  documentationUrl = 'https://knowamazon.com/agents.md#live';
  properties = [{ displayName: 'Workspace API Key', name: 'apiKey', type: 'string', typeOptions: { password: true }, required: true, default: '' }];
}

module.exports = { KnowAmazonApi };
