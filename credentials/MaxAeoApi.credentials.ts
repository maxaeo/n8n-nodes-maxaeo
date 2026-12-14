import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

export class MaxAeoApi implements ICredentialType {
	name = 'maxAeoApi';

	displayName = 'MaxAEO API';

	icon: Icon = { light: 'file:../icons/maxaeo.svg', dark: 'file:../icons/maxaeo.dark.svg' };

	documentationUrl = 'https://maxaeo.ai/docs/developers/?utm_source=n8n&utm_medium=integration';

	properties: INodeProperties[] = [
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			required: true,
			description:
				'Create a key at https://maxaeo.ai/developers/?utm_source=n8n&utm_medium=integration. New accounts get 100 free credits.',
		},
		{
			displayName: 'Base URL',
			name: 'baseUrl',
			type: 'string',
			default: 'https://maxaeo.ai/geoapi/geodata/developer',
			description: 'Leave as is unless MaxAEO support gave you a different API address',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	test: ICredentialTestRequest = {
		request: {
			baseURL: '={{$credentials.baseUrl.replace(/\\/+$/, "")}}',
			url: '/platforms/get',
			method: 'POST',
			body: {},
			json: true,
		},
		rules: [
			{
				type: 'responseSuccessBody',
				properties: {
					key: 'ret',
					value: 1030,
					message: 'The API key is missing, invalid, disabled or expired',
				},
			},
		],
	};
}
