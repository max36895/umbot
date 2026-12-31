import { IAppParam } from 'umbot';

export default function (): IAppParam {
    return {
        intents: [
            {
                name: 'by',
                slots: ['^пока$'],
                is_pattern: true,
            },
            {
                name: 'replay',
                slots: ['повтор', 'еще раз'],
            },
            {
                name: 'game',
                slots: ['игра', 'начать игру'],
            },
        ],
    };
}
